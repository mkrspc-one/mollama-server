#!/usr/bin/env node
// Solidline's engine: builds an object from a script or a parts form on the kit, checks it, and writes its files.
//   node solid.mjs build <object.js | object.json> [--name x] [--plan plan.json] [--size "w x d x h"] [--parts "plan lines"]
//                        [--out output] [--preview solid-preview.obj]
// Prints the report, then one line, SOLID {json}, for programs that read it. Needs Node 18 or later and nothing else.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crcOf = (b) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
// An STL file, binary or text, as triangles: pos holds each corner's x, y, z, and tri counts them three to a triangle.
export const readStl = (buffer) => {
  const pos = [];
  const count = buffer.length >= 84 ? buffer.readUInt32LE(80) : 0;
  if (count > 0 && buffer.length === 84 + count * 50) {
    for (let i = 0; i < count; i++) for (let v = 0; v < 3; v++) for (let k = 0; k < 3; k++) pos.push(buffer.readFloatLE(84 + i * 50 + 12 + v * 12 + k * 4));
  } else {
    for (const m of buffer.toString('utf8').matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) pos.push(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  if (!pos.length || pos.length % 9) throw new Error('the part made no triangles');
  return { pos: new Float32Array(pos), tri: Uint32Array.from({ length: pos.length / 3 }, (_, i) => i) };
};
export const zipOf = (entries) => {
  const heads = [], dir = [];
  let at = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name), packed = zlib.deflateRawSync(e.data, { level: 9 }), crc = crcOf(e.data);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(8, 8); h.writeUInt32LE(crc, 14); h.writeUInt32LE(packed.length, 18); h.writeUInt32LE(e.data.length, 22); h.writeUInt16LE(name.length, 26);
    heads.push(h, name, packed);
    const d = Buffer.alloc(46); d.writeUInt32LE(0x02014b50, 0); d.writeUInt16LE(20, 4); d.writeUInt16LE(20, 6); d.writeUInt16LE(8, 10); d.writeUInt32LE(crc, 16); d.writeUInt32LE(packed.length, 20); d.writeUInt32LE(e.data.length, 24); d.writeUInt16LE(name.length, 28); d.writeUInt32LE(at, 42);
    dir.push(d, name);
    at += 30 + name.length + packed.length;
  }
  const size = dir.reduce((t, b) => t + b.length, 0), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(size, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...heads, ...dir, end]);
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (file) => fs.readFileSync(path.join(HERE, file), 'utf8');
const round = (v) => Number(v).toLocaleString('en-GB', { maximumFractionDigits: 1 });
const clip = (text, most) => (String(text).length > most ? `${String(text).slice(0, most - 1)}…` : String(text));

// The kit, in this program's own context (manifold takes only arrays made here).
export const loadKit = async () => {
  const S = new Function(`${read('kit/solid.js')}\nreturn SolidKit;`)()({ mk: () => ({}), disposer: () => ({}) });
  const { ModelKit, PartKit } = new Function(`${read('kit/model.js')}\nreturn { ModelKit, PartKit };`)();
  const { default: Module } = await import(pathToFileURL(path.join(HERE, 'kit', 'manifold.mjs')).href);
  const wasm = await Module(); wasm.setup();
  return { S, P: PartKit(S, { model: ModelKit(wasm) }) };
};

// A script that cannot be read says where before anything runs. A script ending too soon names the bracket left open.
export const writingFault = (code) => {
  const lines = String(code).split('\n');
  try {
    new vm.Script(`(function (P) {\n${code}\n})`, { filename: 'object.js' });
    return null;
  } catch (error) {
    let at = (Number((String(error.stack || '').match(/^object\.js:(\d+)/) || [])[1]) || 0) - 1;
    let open = '';
    if (/end of input/i.test(error.message)) {
      const stack = [], pairs = { ')': '(', ']': '[', '}': '{' };
      lines.forEach((line, n) => {
        const bare = line.replace(/\/\/.*$/, '').replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
        for (const ch of bare) { if ('([{'.includes(ch)) stack.push([ch, n + 1]); else if (pairs[ch] && stack.length && stack.at(-1)[0] === pairs[ch]) stack.pop(); }
      });
      if (stack.length) { at = stack.at(-1)[1]; open = ` The ${stack.at(-1)[0]} on line ${at} is never closed: close it, or the script was cut off and its end must be sent with solid_change add.`; }
    }
    if (at < 1 || at > lines.length) at = Math.min(Math.max(at, 0), lines.length);
    const near = at > 0 ? `\n${lines.slice(Math.max(0, at - 3), at + 2).map((text, index) => `${String(Math.max(1, at - 2) + index).padStart(4)}: ${clip(text, 200)}`).join('\n')}` : '';
    return `The script cannot be read: ${error.message}${at > 0 ? ` (line ${at}; the mistake may be on a line just above it)` : ''}.${open}${near}`;
  }
};

// Two slips a change leaves behind, mended before the script runs: a one-line declaration written again keeps only its
// last version, and a second list of parts after the returned one is taken out.
const MAKES_P = /^\s*(?:(?:const|let|var)\s+(?:P|\{[^}]*\bP\b[^}]*\})\s*=|import\s.*\bfrom\s|import\s*['"]|(?:const|let|var)\s+(?:\w+|\{[^}]*\})\s*=\s*require\s*\()/;
export const slips = (source) => {
  let lines = String(source).split('\n');
  const said = [], at = new Map();
  const before = lines.length;
  lines = lines.filter((line) => !MAKES_P.test(line));
  const stripped = before - lines.length;
  lines.forEach((line, n) => { const m = /^(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=.*;\s*(?:\/\/.*)?$/.exec(line); if (m) at.set(m[1], [...(at.get(m[1]) || []), n]); });
  const drop = new Set();
  for (const [name, places] of at) if (places.length > 1) { places.slice(0, -1).forEach((n) => drop.add(n)); said.push(name); }
  if (drop.size) lines = lines.filter((_, n) => !drop.has(n));
  const start = lines.findIndex((line) => /^\s*return\s*\[/.test(line));
  const end = start >= 0 ? lines.findIndex((line, n) => n > start && /^\s*\];?\s*$/.test(line)) : -1;
  let tail = false;
  if (end >= 0 && end < lines.length - 1 && lines.slice(end + 1).some((line) => line.trim()) && lines.slice(end + 1).every((line) => !line.trim() || /^\s*(?:P\.part\(.*\),?|\];?)\s*$/.test(line))) { lines = lines.slice(0, end + 1); tail = true; }
  return { code: lines.join('\n'), said, tail, stripped };
};

export const planSize = (text) => {
  const said = String(text || '');
  const numbers = (said.match(/\d+(?:\.\d+)?/g) || []).map(Number).filter((one) => one > 0);
  if (numbers.length >= 3 && !/[a-z]{3,}/i.test(said.replace(/\bmm\b|\bx\b|×/gi, ''))) return numbers.slice(0, 3);
  const out = [null, null, null];
  const find = (words) => { const m = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(?:mm)?\\s*(?:${words})|(?:${words})\\s*(?:of\\s*)?(\\d+(?:\\.\\d+)?)`, 'i').exec(said); return m ? Number(m[1] || m[2]) : null; };
  const across = find('Ø|diameter|across|round');
  if (across) { out[0] = across; out[1] = across; }
  out[0] = find('wide|width|long|length') ?? out[0];
  out[1] = find('deep|depth') ?? out[1];
  out[2] = find('tall|high|height') ?? out[2];
  if (out.every((v) => v === null) && numbers.length >= 3) return numbers.slice(0, 3);
  if (out.every((v) => v === null) && /Ø/.test(said) && numbers.length === 2) return [numbers[0], numbers[0], numbers[1]];
  return out.some((v) => v !== null) ? out : null;
};

// The plan against the object built: its overall size side by side (x, y, z, not sorted, so a wheel lying flat that
// should stand is found), every part the plan names among the parts built, and a part named as a shell that is solid.
const HOLLOW_NAME = /\b(?:shade|cup|mug|bowl|pot|vase|bucket|tube|pipe|hood|housing|shell|funnel)s?\b|(?<=_)(?:shade|cup|bowl|pot|tube|pipe|hood|housing|shell)\b/i;
export const planFaults = (input, facts) => {
  const faults = [];
  const plan = String(input?.parts ?? '').trim(), planned = planSize(input?.size), measured = facts?.size;
  if ((!plan || !planned) && !input?.form) faults.push('Give the plan with the build: parts (one line a part: name, size in mm, where it sits, what it joins) and size (the whole object, width × depth × height in mm), so it can be checked against what you meant.');
  if (planned && Array.isArray(measured) && measured.length === 3) {
    const names = ['wide (x)', 'deep (y)', 'tall (z)'];
    let off = [0, 1, 2].filter((k) => planned[k] > 0 && (measured[k] < planned[k] * 0.6 || measured[k] > planned[k] * 1.6));
    // Numbers of the request that cannot all hold (a round base 230 wide cannot be 130 deep) are said, not failed.
    const round = Math.abs(measured[0] - measured[1]) < 0.04 * Math.max(measured[0], measured[1]);
    if (round && planned[0] > 0 && planned[1] > 0 && Math.abs(planned[0] - planned[1]) > 0.25 * Math.max(planned[0], planned[1]) && off.some((k) => k < 2) && off.filter((k) => k < 2).length < 2) {
      faults.push(`Note: the plan's ${Math.round(planned[0])} mm wide and ${Math.round(planned[1])} mm deep cannot both hold for a round object; it is ${Math.round(measured[0])} × ${Math.round(measured[1])} mm.`);
      off = off.filter((k) => k === 2);
    }
    const upright = planned[2] > 0 && planned[0] > 0 && planned[1] > 0 && measured[2] > planned[2] * 1.25 && (measured[0] < planned[0] * 0.75 || measured[1] < planned[1] * 0.75)
      ? (facts?.parts || []).filter((one) => Array.isArray(one.size) && one.size[2] >= 2.5 * Math.max(one.size[0], one.size[1])).map((one) => `${one.name} (${one.size.map((v) => Math.round(v)).join(' × ')} mm)`) : [];
    if (upright.length) faults.push(`${upright.join(', ')} ${upright.length === 1 ? 'stands' : 'stand'} straight up, which makes the object too tall and too narrow. A part that should reach out sideways or lean is turned before it is placed: .turn(0, 90, 0) lays it along x, .turn(0, 60, 0) leans it 60 degrees.`);
    // Something that folds, opens or turns is measured at rest: smaller than planned there is a note, not a fault.
    const moves = (facts?.motion?.joints || []).some((j) => j.kind && j.kind !== 'fix');
    if (moves && off.length && off.every((k) => measured[k] < planned[k])) { faults.push(`Note: at rest it is ${off.map((k) => `${Math.round(measured[k])} mm ${names[k]}`).join(' and ')}, smaller than the plan's ${off.map((k) => `${Math.round(planned[k])} mm`).join(' and ')}; right if the plan's size is when it is open or set up, wrong if not.`); off.length = 0; }
    if (off.length) faults.push(`It is ${off.map((k) => `${Math.round(measured[k])} mm ${names[k]}`).join(' and ')}, but the plan says ${off.map((k) => `${Math.round(planned[k])} mm`).join(' and ')}. Every shape starts standing upright: a part that should lie on its side (a wheel on its rim, an axle across, an arm reaching out) needs .turn(...), such as P.cyl(r, w).turn(90, 0, 0) for a wheel. Compare the views below with the object.`);
  }
  for (const one of facts?.parts || []) {
    const box = Array.isArray(one.size) ? one.size.reduce((a, b) => a * b, 1) : 0;
    if (HOLLOW_NAME.test(String(one.name)) && box > 0 && Number(one.volume) > box * 0.2) faults.push(`${one.name} is solid all through, but a ${String(one.name).match(HOLLOW_NAME)[0].toLowerCase()} is a thin shell. Hollow it: P.tube(outer, inner, h) for a straight one, or cut a slightly smaller copy out of it, such as P.cut(P.cone(r1, r2, h), P.cone(r1 - 2, r2 - 2, h + 2).move(0, 0, -1)).`);
  }
  const built = (facts?.parts || []).map((one) => String(one.name).toLowerCase().replace(/[^a-z0-9]/g, ''));
  const missing = plan.split(/\r?\n/).map((line) => line.replace(/^[\s*\-\d.)]+/, '').split(/[:–]| - /)[0].trim()).filter((name) => name.length >= 3)
    .filter((name) => { const key = name.toLowerCase().replace(/[^a-z0-9]/g, ''); return key && !built.some((one) => one.includes(key) || key.includes(one)); });
  if (missing.length) faults.push(`Note: the plan names ${missing.join(', ')}, but no part is called that. Build each as its own part, or take it out of the plan.`);
  return faults;
};

// The plan's joins against what the solids really touch: a part joined to none of the parts its plan line names,
// directly or through one piece between (a pin, a bolt), is placed wrong. Words that also say where (base, top) are left.
const PLAN_COMMON = new Set(['base', 'body', 'side', 'sides', 'front', 'back', 'face', 'edge', 'head', 'ring', 'plate', 'frame', 'shell', 'main', 'center', 'centre', 'bottom', 'cover', 'stand', 'core', 'case']);
export const joinFaults = (plan, parts, pairs) => {
  const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const names = parts.map((p) => p.name), keyOf = new Map(names.map((name) => [name, squash(name)])), touching = new Map(names.map((name) => [name, new Set()]));
  for (const pair of pairs) if (pair.is !== 'NEAR_GAP') { touching.get(pair.a)?.add(pair.b); touching.get(pair.b)?.add(pair.a); }
  const faults = [];
  for (const line of String(plan || '').split(/\r?\n/)) {
    const [head, ...rest] = line.split(/[:–]| - /);
    const own = names.filter((name) => keyOf.get(name).length >= 3 && squash(head) === keyOf.get(name));
    if (own.length !== 1) continue;
    const self = own[0], text = squash(rest.join(' '));
    const named = names.filter((name) => name !== self && keyOf.get(name).length >= 4 && !PLAN_COMMON.has(keyOf.get(name)) && text.includes(keyOf.get(name)));
    if (!named.length) continue;
    const near = touching.get(self) || new Set();
    const between = (mid) => /pin|bolt|screw|axle|hinge|shaft|nut|washer|rivet|dowel|fork|clevis|bracket|joint|bearing|spacer|collar|clip/i.test(mid);
    const reached = named.some((other) => near.has(other) || [...near].some((mid) => between(mid) && touching.get(mid)?.has(other)));
    if (!reached) faults.push(`${self} should join ${named.join(' and ')} by the plan, but it touches ${near.size ? [...near].join(', ') : 'nothing'}. Place it with P.place against ${named[0]}.`);
  }
  return faults;
};

// A part a form puts on another must touch it, and a pin must touch (or run a gap of P.CLEAR in) what it goes through.
export const formFaults = (relations, pairs) => {
  const near = (a, b) => (pairs || []).find((p) => (p.a === a && p.b === b) || (p.a === b && p.b === a));
  const faults = [];
  for (const r of relations || []) {
    const pair = near(r.a, r.b);
    if (r.kind === 'on' && !(pair && pair.is !== 'NEAR_GAP') && !(r.lift > 0 && pair && pair.gap <= r.lift + 0.3) && pair && pair.gap <= 2.5) { faults.push(`Note: ${r.a} sits ${pair.gap} mm off ${r.b}'s face; right for a running gap, else set its on again so they touch.`); continue; }
    if (r.kind === 'on' && !(pair && pair.is !== 'NEAR_GAP') && !(r.lift > 0 && pair && pair.gap <= r.lift + 0.3)) faults.push(`${r.a} is on ${r.b} by the form, but they do not touch${pair ? ` (${pair.gap} mm apart)` : ''}. A step after it changed one of them: give ${r.a} its on again, or set its offset.`);
    if (r.kind === 'through' && !(pair && (pair.is !== 'NEAR_GAP' || pair.gap <= 0.35))) faults.push(`${r.a} goes through ${r.b} by the form, but it does not reach it. Give ${r.a} the same between, or place it on the line through ${r.b}.`);
    if (r.kind === 'route') {
      for (const end of r.ends) { const p = near(r.a, end); if (!(p && (p.is !== 'NEAR_GAP' || p.gap <= 0.35))) faults.push(`${r.a} should start or end at ${end}, but it does not reach it: give the port as the face of ${end} it leaves from (at).`); }
      const allowed = new Set([...r.ends, ...r.via]);
      for (const p of pairs || []) if (p.is === 'CROSSING' && (p.a === r.a || p.b === r.a)) { const other = p.a === r.a ? p.b : p.a; if (!allowed.has(other)) faults.push(`${r.a} passes through ${other} (${round(p.overlap)} mm³): route it past ${other} with via, on the side it should run along.`); }
    }
  }
  return faults;
};

// What the motion study found, in words, and what a viewer needs to play it. A motion that cannot run, a collision, a
// loop that cannot close, a joint off its parts and a missed target are faults; the rest are notes.
export const motionReport = (m) => {
  const empty = { faults: [], notes: [], lines: [], play: null };
  if (!m) return empty;
  if (m.problems?.length) return { ...empty, faults: [`The parts cannot move: ${m.problems.join('; ')}.`] };
  const unit = (j) => (m.joints.find((x) => x.name === j)?.kind === 'slide' ? ' mm' : '°');
  const lines = [`Motion: ${m.joints.map((j) => (j.kind === 'fix' ? `${j.child} fixed to ${j.parent}` : `${j.name} (${j.kind}, ${j.child} on ${j.parent}${j.limits ? `, ${j.limits.map(round).join(' to ')}${unit(j.name)}` : ''})`)).join('; ')}${m.couplings.length ? `; ${m.couplings.map((c) => `${c.driven} driven by ${c.driver} (${c.kind}, ${Number(c.ratio).toLocaleString('en-GB', { maximumSignificantDigits: 3 })})`).join('; ')}` : ''}.`];
  for (const st of m.studies) lines.push(`Study "${st.name}", ${st.frames.length} positions: ${Object.entries(st.ranges).filter(([, [a, b]]) => b - a > 1e-6).map(([j, [a, b]]) => `${j} ${round(a)} to ${round(b)}${unit(j)}`).join(', ') || 'nothing moved'}; ${st.hits.length ? `${st.hits.length} ${st.hits.length === 1 ? 'collision' : 'collisions'}` : 'no part passes into another'}.`);
  for (const t of m.targets || []) if (t.value !== undefined) lines.push(`Target "${t.label}": ${t.metric} = ${round(t.value)}, ${t.met ? 'met' : 'missed'}.`);
  const name = (n) => String(n).replace(/\s+/g, '_');
  const play = m.studies.length ? { joints: m.joints.map((j) => ({ ...j, parent: name(j.parent), child: name(j.child) })), couplings: m.couplings, studies: m.studies.map((st) => ({ name: st.name, drive: Object.keys(st.drive), frames: st.frames })) } : null;
  return { faults: m.issues.filter((i) => i.fault).map((i) => i.text), notes: m.issues.filter((i) => !i.fault).map((i) => (/^Assumed: /.test(i.text) ? i.text : `Note: ${i.text}`)), lines, play };
};

// The engineering plan, checked: every motion has a joint; every joint and every join the assembly names is held by a
// fastener, a fit or a joint; the fasteners named exist; every part reaches the base through what holds it; the sizes
// match the real numbers the plan rests on (within 15%).
export const ROLES = ['base', 'structure', 'mechanism', 'controls', 'subject', 'housing', 'fasteners'];
const HOLDS = /\b(?:screw|bolt|pin|axle|rivet|nail|dowel|fit|press|glue|weld|snap|clip|joint|hinge|thread|magnet|tape|key)\b/i;
export const engineeringFaults = (plan, facts, motion) => {
  if (!plan || typeof plan !== 'object') return [];
  const faults = [], names = (facts.parts || []).map((p) => p.name), has = new Set(names), joints = motion?.joints || [];
  const roles = plan.parts && typeof plan.parts === 'object' ? plan.parts : {};
  const listed = Object.entries(roles).flatMap(([role, list]) => [].concat(list || []).map((n) => [role, String(n)]));
  const unknownRoles = Object.keys(roles).filter((role) => !ROLES.includes(role));
  if (unknownRoles.length) faults.push(`The plan's parts are grouped by role: ${ROLES.join(', ')}; ${unknownRoles.join(', ')} ${unknownRoles.length === 1 ? 'is' : 'are'} not one.`);
  const absent = listed.filter(([, n]) => !has.has(n)).map(([, n]) => n);
  if (absent.length) faults.push(`Note: the plan lists ${absent.join(', ')}, but no part is called that${names.length ? ` (the parts are ${names.join(', ')})` : ''}.`);
  // How it works: each job the product does, the parts that do it and how. A slab with a stick is not a laptop stand.
  const works = [].concat(plan.works || []).filter((w) => w && typeof w === 'object');
  if (!works.length) faults.push(`Say how it works in the plan's works: [{"job": "what it does for the person", "parts": ["the parts that do it"], "how": "the physics: what holds, stops, guides or carries"}], one job a line. A laptop stand: holds the laptop (top plate, lip so it cannot slide off), sets the angle (leg on a hinge, notches or a stop for each angle), stays put and quiet (rubber feet), lets air under (open back). Build a part for every job.`);
  for (const w of works) {
    const list = [].concat(w.parts || []).map(String);
    if (!list.length) faults.push(`The job "${w.job || '?'}" names no parts: say which parts do it.`);
    const lacking = list.filter((n) => !has.has(n) && !names.some((x) => normName(x) === normName(n)));
    if (lacking.length) faults.push(`The job "${w.job || '?'}" needs ${lacking.join(', ')}, but no part is called that: build ${lacking.length > 1 ? 'them' : 'it'}${names.length ? ` (the parts are ${names.join(', ')})` : ''}.`);
    if (!String(w.how || '').trim()) faults.push(`The job "${w.job || '?'}" does not say how: what holds, stops, guides or carries, so the parts can be checked against it.`);
  }
  for (const m of [].concat(plan.moves || [])) {
    const what = String(m?.joint || m?.part || m?.what || '');
    if (what && !joints.some((j) => j.kind !== 'fix' && (j.name === what || j.child === what))) faults.push(`The plan says ${what} moves${m.range ? ` (${JSON.stringify(m.range)})` : ''}, but no joint moves it: give it a hinge or a slide.`);
    // The pose it stands in: a stand that rests at 20° must be built at 20°, not drawn flat and only able to reach it.
    const restWord = m?.rest ?? m?.rests ?? m?.rests_at ?? m?.at_rest ?? m?.sits_at;
    const rest = typeof restWord === 'number' ? restWord : parseFloat(String(restWord ?? '').replace(',', '.'));
    const j = joints.find((x) => x.kind !== 'fix' && (x.name === what || x.child === what));
    if (j && Number.isFinite(rest)) {
      const home = Number(j.home) || 0, unit = j.kind === 'slide' ? ' mm' : '°';
      if (Math.abs(home - rest) > (j.kind === 'slide' ? 1 : 2)) faults.push(`The plan says ${what} rests at ${rest}${unit}, but it is built at ${+home.toFixed(1)}${unit}: build it in its resting pose (turn or move it there where it is placed) and give its joint home: ${rest}, so it is checked and drawn standing as it is used.`);
      else if (j.limits && (rest < j.limits[0] - 1e-6 || rest > j.limits[1] + 1e-6)) faults.push(`The plan says ${what} rests at ${rest}${unit}, outside its joint's limits [${j.limits.join(', ')}].`);
    }
  }
  const assembly = [].concat(plan.assembly || []);
  const joined = (a, b) => assembly.find((s) => Array.isArray(s?.join) && s.join.map(String).includes(a) && s.join.map(String).includes(b));
  if (assembly.length) for (const j of joints) if (j.kind === 'hinge' || j.kind === 'slide') { const s = joined(j.parent, j.child); if (!s || !HOLDS.test(String(s.by || '').replace(/[_-]+/g, ' '))) faults.push(`Joint ${j.name} (${j.parent} to ${j.child}) is not held in the plan's assembly: add {"join": ["${j.parent}", "${j.child}"], "by": "pin" (or a screw, a fit...)}.`); }
  for (const s of assembly) {
    if (!Array.isArray(s?.join) || s.join.length !== 2) continue;
    const [a, b] = s.join.map(String);
    for (const n of [a, b]) if (!has.has(n)) faults.push(`The assembly joins ${a} and ${b}, but there is no part ${n}.`);
    if (!HOLDS.test(String(s.by || '').replace(/[_-]+/g, ' '))) faults.push(`The assembly joins ${a} and ${b} by ${s.by ? `"${s.by}"` : 'nothing'}: say what holds them (a screw, a pin, a fit, glue, a snap).`);
    // How two parts are held (glue, a press fit, a bearing bore) is taken as said; only hardware that is a part of its own
    // (a screw, bolt, nut, rivet, pin, dowel, key or washer) must be built.
    if (s.fastener && !has.has(String(s.fastener)) && /\b(?:screws?|bolts?|nuts?|rivets?|pins?|dowels?|keys?|washers?)\b/i.test(String(s.fastener)) && !/\b(?:fit|bore|glue|press)\b/i.test(String(s.fastener))) faults.push(`The assembly fastens ${a} and ${b} with ${s.fastener}, but there is no part ${s.fastener}: build it, or name the part that does.`);
  }
  for (const f of [].concat(roles.fasteners || [])) if (has.has(String(f)) && !assembly.some((s) => String(s?.fastener) === String(f) || (Array.isArray(s?.join) && s.join.map(String).includes(String(f))))) faults.push(`${f} is a fastener in the plan, but the assembly does not say what it holds.`);
  // The load path: from the base, through touching parts, joints and fixings, every part must be reached.
  const edges = new Map(names.map((n) => [n, new Set()]));
  const link = (a, b) => { edges.get(a)?.add(b); edges.get(b)?.add(a); };
  for (const p of facts.pairs || []) if (p.is !== 'NEAR_GAP' || p.gap <= 0.35) link(p.a, p.b);
  for (const j of joints) link(j.parent, j.child);
  const base = [].concat(roles.base || []).map(String).filter((n) => has.has(n));
  const start = base.length ? base : [...(facts.parts || [])].sort((a, b) => a.min[2] - b.min[2]).slice(0, 1).map((p) => p.name);
  const seen = new Set(start), todo = [...start];
  while (todo.length) for (const next of edges.get(todo.pop()) || []) if (!seen.has(next)) { seen.add(next); todo.push(next); }
  const loose = names.filter((n) => !seen.has(n));
  if (loose.length && names.length > 1) faults.push(`${loose.join(', ')} ${loose.length === 1 ? 'is' : 'are'} held by nothing that reaches the base (${start.join(', ')}): ${loose.length === 1 ? 'it rests' : 'they rest'} only on each other, or on nothing.`);
  for (const t of [].concat(plan.truth || [])) {
    const part = (facts.parts || []).find((p) => p.name === String(t?.part));
    if (!t || typeof t.value !== 'number') continue;
    if (!part) { if (t.part) faults.push(`The plan's truth is about ${t.part}, but there is no part ${t.part}.`); continue; }
    const s = part.size, sorted = [...s].sort((a, b) => b - a), measure = String(t.measure || 'size').toLowerCase();
    // A round part's diameter is the two sides that match (a bulb 48 × 48 × 59 is 48 across), not its longest side.
    const round2 = [[0, 1], [0, 2], [1, 2]].map(([i, j]) => [Math.abs(s[i] - s[j]), (s[i] + s[j]) / 2]).sort((a, b) => a[0] - b[0])[0][1];
    const got = { width: s[0], depth: s[1], height: s[2], diameter: round2, length: sorted[0], size: sorted[0], thickness: sorted[2] }[measure];
    if (got === undefined) { faults.push(`The plan's truth measures ${t.part} by ${measure}; use width, depth, height, diameter, length or thickness.`); continue; }
    if (Math.abs(got - t.value) > Math.max(0.15 * t.value, 0.5)) faults.push(`${t.part} is ${round(got)} mm in ${measure}, but the plan's truth says ${round(t.value)} mm${t.source ? ` (${t.source})` : ''}.`);
  }
  return faults;
};

// After a clean build: the real details the object has that the build lacks. Said once, never a reason to fail.
export const detailNotes = (plan, facts, described) => {
  const out = [], names = (facts.parts || []).map((p) => p.name), roleOf = new Map();
  for (const [role, list] of Object.entries(plan?.parts || {})) for (const n of [].concat(list || [])) roleOf.set(String(n), role);
  for (const p of facts.parts || []) {
    const d = described[p.name] || {}, role = roleOf.get(p.name) || '', big = Math.max(...p.size) >= 30;
    if (big && !d.rounded && ['base', 'structure', 'housing', ''].includes(role) && d.square) out.push(`${p.name} has sharp edges all round: real ones are rounded or chamfered (do round / P.fillet, or chamfer).`);
    if (/base|plate|bracket|mount|foot|feet/i.test(p.name) && p.genus === 0) out.push(`${p.name} has no holes: what fixes it down or holds the parts on it (holes, with screws)?`);
    if (/knob|dial|handle|grip|wheel nut|thumb/i.test(p.name) && !(d.marks || []).includes('knurl')) out.push(`${p.name} is gripped: a real one is knurled or ribbed (P.knurl).`);
    if (/spring/i.test(p.name) && !(d.marks || []).includes('coil')) out.push(`${p.name} should show its coils (P.coil).`);
    if (/scale|ruler|gauge|dial/i.test(p.name) && !(d.marks || []).includes('ticks')) out.push(`${p.name} reads a value: give it its ticks (P.ticks).`);
  }
  const fasteners = names.filter((n) => /screw|bolt|pin|rivet|nut|dowel/i.test(n) || roleOf.get(n) === 'fasteners');
  if (names.length >= 3 && !fasteners.length) out.push('Nothing holds the parts together: the real object has screws, pins, a fit or glue at its joins. Add them as parts (screw, pin, bolt) and say so in the assembly.');
  if (fasteners.some((n) => /screw|bolt/i.test(n)) && !names.some((n) => /washer/i.test(n))) out.push('A screw or bolt usually has a washer under its head (washer).');
  return out.slice(0, 8);
};

export const CRITIC = 'Before you say it is done, compare the three views (and the photograph\'s outline, if you looked the object up) with your plan, and say in one line what still differs.';

const VIEW_ORDER = ['front', 'side', 'top'];
// Runs a script or a form, checks it, writes its files. Returns everything a caller needs to report it.
// A part the plan says moves, with no joint in the form, is hinged to the part it is made on (or between); the kit then
// turns it where the two meet and says so. A model that planned the motion but left out the joint still gets it.
const normName = (n) => String(n ?? '').toLowerCase().replace(/[\s_-]+/g, ' ').trim();
export const movesJoined = (form, plan) => {
  const moves = [].concat(plan?.moves || []).map((m) => String(m?.part || m?.what || '')).filter(Boolean);
  if (!moves.length || !Array.isArray(form?.steps)) return form;
  const steps = form.steps.filter((st) => st && typeof st === 'object'), makes = steps.filter((st) => st.make !== undefined);
  const named = (n) => makes.find((st) => normName(st.make) === normName(n));
  const moving = (st) => st.joint !== undefined && !/^(?:fixed|fix|rigid|glue|glued|weld|welded|bolted|screwed|attached|mount|mounted)$/i.test(String(st.joint).trim());
  const jointed = (n) => steps.some((st) => moving(st) && normName([].concat(st.between || []).at(-1) ?? st.part ?? '') === normName(n));
  // A part the plan says moves, held only by a fixed joint, turns on that joint instead.
  form = { ...form, steps: form.steps.map((st) => (st && st.joint !== undefined && !moving(st) && moves.some((m) => normName(m) === normName([].concat(st.between || []).at(-1))) ? { ...st, joint: 'hinge' } : st)) };
  const added = [], rangeOf = (n) => { const m = [].concat(plan?.moves || []).find((x) => normName(x?.part || x?.what) === normName(n)); return Array.isArray(m?.range) && m.range.length === 2 && m.range.every((v) => typeof v === 'number') ? m.range : null; };
  // A joint with no limits takes the plan's range for the part it moves, so a lid is not swung through a full turn.
  const steps2 = form.steps.map((st) => (st && st.joint !== undefined && st.limits === undefined && /hinge|slide|pivot|swivel|revolute|pin|rotate/i.test(String(st.joint)) && rangeOf([].concat(st.between || []).at(-1) ?? st.part ?? st.child) ? { ...st, limits: rangeOf([].concat(st.between || []).at(-1) ?? st.part ?? st.child) } : st));
  for (const m of moves) {
    const st = named(m);
    if (!st || jointed(st.make)) continue;
    const on = st.on === undefined ? null : typeof st.on === 'string' ? st.on : st.on?.part, between = [].concat(st.between || [])[0];
    const parent = on || between || (makes[0] && makes[0] !== st ? makes[0].make : null);
    if (parent && named(parent)) added.push({ joint: 'hinge', between: [String(named(parent).make), String(st.make)], ...(rangeOf(st.make) ? { limits: rangeOf(st.make) } : {}) });
  }
  return { ...form, steps: [...steps2, ...added] };
};

export const build = async ({ source, form = null, name = 'object', plan = null, size = '', parts = '', out = 'output', preview = null, page = true, stripped = 0 }) => {
  const { P } = await loadKit();
  let given;
  try {
    if (form) given = P.build(movesJoined(form, plan));
    else {
      const unreadable = writingFault(source);
      if (unreadable) return { error: unreadable, unreadable: true };
      const made = [], part = P.part;
      P.part = (...a) => { const p = part(...a); made.push(p); return p; };
      try {
        const fn = vm.runInNewContext(`(function (P) {\n${source}\n})`, { Math, console }, { filename: `${name}.js`, lineOffset: -1 });
        given = fn(P);
      } catch (e) {
        const at = String(e && e.stack || '').match(new RegExp(`${name.replace(/[^\w]/g, '\\$&')}\\.js:(\\d+)`));
        return { error: String(e && e.message || e), line: at ? Number(at[1]) : null };
      }
      if (!(Array.isArray(given) && given.length)) given = made;
    }
  } catch (e) { return { error: String(e && e.message || e) }; }
  const relations = Array.isArray(given) && Array.isArray(given.relations) ? given.relations : null;
  // Motion written into the list (P.hinge, P.fix, P.study) has already been recorded: only the parts are kept.
  const list = (Array.isArray(given) ? given.flat(3) : []).filter((p) => p && typeof p === 'object' && (p.shape || p.kind));
  const bare = list.filter((p) => !p.shape);
  if (bare.length && list.length > bare.length) return { error: `the list holds ${bare.length} shape${bare.length > 1 ? 's' : ''} not given a name: wrap each in P.part(name, shape)` };
  if (!list.length || list.some((p) => !p || !p.shape)) return { error: 'the script gave no parts: end it with return [P.part(name, shape), ...], one part for each piece' };
  const seen = new Set();
  for (const p of list) { if (seen.has(p.name)) return { error: `two parts are both called "${p.name}": give every part its own name` }; seen.add(p.name); }
  // Parts that move in or against the part they are joined to get the room they move through cut out of it first.
  const swept = [];
  if (P.motionGiven()) {
    try {
      const pre = P.moveThrough(list, { cuts: true });
      for (const m of pre.shifts || []) { const part = list.find((p) => p.name === m.part); if (!part) continue; part.shape = part.shape.move(...m.by); swept.push(`${m.part} caught ${m.from} as it turned, so it was moved [${m.by.join(', ')}] along its hinge to sit beside it; make sure what it turns on still reaches it`); }
      for (const c of pre.cuts || []) { const part = list.find((p) => p.name === c.part); if (!part) continue; part.shape = P.cut(part.shape, c.cutter); swept.push(`${c.part} has the room ${c.by} moves through cut out of it (in "${c.study}"), so ${c.by} moves in it without passing into it; leave 0.3 mm more for a printed fit`); }
    } catch { /* the motion is checked again below */ }
  }
  let check;
  try { check = P.check(list); } catch (e) { return { error: `the parts could not be made into solids: ${String(e && e.message || e)}` }; }
  fs.mkdirSync(out, { recursive: true });
  const files = [];
  const write = (file, data) => { fs.writeFileSync(path.join(out, file), data); files.push(file); };
  write(`${name}.stl`, Buffer.from(P.files(list, 'stl')));
  write(`${name}.glb`, Buffer.from(P.files(list, 'glb')));
  write(`${name}.3mf`, Buffer.from(P.files(list, '3mf')));
  // Every part on its own, laid on the bed at the middle, in one zip: what is printed is the parts, not the assembly.
  try {
    const own = list.map((part) => {
      const m = check.parts.find((x) => x.name === part.name);
      const at = m ? [-(m.min[0] + m.size[0] / 2), -(m.min[1] + m.size[1] / 2), -m.min[2]] : [0, 0, 0];
      return { name: `${String(part.name).replace(/[^A-Za-z0-9_.-]+/g, '-')}.stl`, data: Buffer.from(P.files([{ ...part, shape: part.shape.move(...at) }], 'stl')) };
    });
    if (own.length > 1) write(`${name}-parts.zip`, zipOf(own));
  } catch { /* the assembly's own files are enough */ }
  write(form ? `${name}.json` : `${name}.js`, form ? JSON.stringify(form, null, 1) : source);
  const obj = P.files(list, 'obj', { plain: true });
  if (preview) fs.writeFileSync(preview, obj);
  const lo = [0, 1, 2].map((k) => Math.min(...check.parts.map((p) => p.min[k]))), hi = [0, 1, 2].map((k) => Math.max(...check.parts.map((p) => p.min[k] + p.size[k])));
  let views = null;
  try { views = P.views(list, { cols: 36, rows: 18 }); } catch { views = null; }
  let motion = null;
  if (P.motionGiven()) { try { motion = P.moveThrough(list); } catch (e) { motion = { ok: false, problems: [String(e && e.message || e)] }; } }
  const facts = { views, parts: check.parts, pairs: check.pairs, floating: check.floating, near: check.near, size: hi.map((v, k) => +(v - lo[k]).toFixed(1)), motion, relations };
  const described = Object.fromEntries(list.map((p) => [p.name, P.describe ? P.describe(p) : {}]));
  const report = reportOf({ facts, plan, size, parts, form: !!form, described, assumed: [...(stripped ? ['the lines that made P were taken out: P is given'] : []), ...(given.assumed || []), ...swept] });
  report.scene = sceneOf({ name, facts, plan, play: report.play, order: given.order, leave: given.leave });
  try { const bom = check.parts.map((p) => ({ name: p.name, count: Math.max(1, p.pieces), material: p.material || 'pla', size: p.size.map((v) => Math.round(v * 10) / 10).join(' × ') })); const o2 = { title: name, bom, facts: `${check.parts.length} parts · ${round(report.scene.info.mass)} g` }; write(`${name}-drawing.svg`, P.sheet(list, o2)); write(`${name}-drawing.pdf`, Buffer.from(P.sheetPdf(list, o2))); } catch { /* the 3D files still stand */ }
  if (page) { try { write(`${name}.html`, pageOf(obj, report.scene, name)); } catch { /* the page is extra */ } }
  return { name, facts, report, files };
};

// What the viewer draws besides the parts: the joints and studies to play, each part's role (one accent: the subject),
// the order it goes together in and the way each part leaves, and the frame's title and facts.
const FASTENER = /screw|bolt|nut|washer|pin|rivet|dowel|clamp/i, HOUSING = /housing|shell|cover|casing|case|hood|lid|enclosure/i;
export const sceneOf = ({ name, facts, plan, play, order, leave }) => {
  const names = facts.parts.map((p) => p.name), roles = {};
  for (const role of ROLES) for (const n of [].concat(plan?.parts?.[role] || [])) if (names.includes(String(n)) && !roles[String(n)]) roles[String(n)] = role;
  if (Object.keys(roles).length) for (const n of names) if (!roles[n]) roles[n] = FASTENER.test(n) ? 'fasteners' : 'structure';
  const assembled = [].concat(plan?.assembly || []).flatMap((s) => (Array.isArray(s?.join) ? s.join.map(String) : [])).concat(order || []).filter((n, i, all) => names.includes(n) && all.indexOf(n) === i);
  const tidy = (n) => String(n).replace(/\s+/g, '_');
  // A cover is a housing that does not move on a joint of its own: a hinged lid is opened with its slider, not hidden.
  const moving = new Set((play?.joints || []).map((j) => j.child));
  const shells = names.filter((n) => ([].concat(plan?.parts?.housing || []).map(String).includes(n) || HOUSING.test(n)) && !moving.has(tidy(n)));
  const way = { ...(leave || {}) };
  for (const j of play?.joints || []) { const raw = names.find((n) => tidy(n) === j.child); if (j.kind === 'slide' && raw && !way[raw]) way[raw] = j.axis; }
  return { joints: [], couplings: [], studies: [], ...(play || {}), roles: Object.fromEntries(Object.entries(roles).map(([k, v]) => [tidy(k), v])), order: (assembled.length ? assembled : names).map(tidy), leave: Object.fromEntries(Object.entries(way).filter(([k]) => names.includes(k)).map(([k, v]) => [tidy(k), v])), shells: shells.map(tidy), info: { title: name, size: facts.size, mass: +facts.parts.reduce((t, p) => t + (p.mass || 0), 0).toFixed(1) } };
};

// The view page with the object in it: the same page the app frames, opening anywhere with readable theme colours.
export const pageOf = (obj, play, name) => {
  let page = read('view.html');
  page = page.replace('/*PARTS*/', () => `\n${obj.replace(/`/g, '')}\n`);
  if (play) page = page.replace('/*JOINTS*/', () => `\n${Buffer.from(JSON.stringify(play)).toString('base64')}\n`);
  return page.replace('<title>Solidline</title>', () => `<title>${String(name).replace(/[<&>"]/g, '')}</title>`);
};

// Everything the report says, sorted: faults always sent back, faults sent back once (a caller may repeat them as notes),
// notes, the measurements and views, and, after a clean build, the details and the critic's question.
// Physics: the plan's loads say what each part carries; the numbers are worked out here, from the part as measured and
// its material, never by the model. Units inside are mm, N, MPa (N/mm²) and N·mm. Each check gives the stress, the
// material's limit and the factor of safety; under 2 is a fault with the size that would pass, under 1 it breaks.
// Yield (or working) strength in MPa and stiffness E in MPa. Printed plastics are weaker across their layers: their
// strength here is already about two thirds of the moulded figure.
export const STRENGTH = {
  pla: [35, 2300], petg: [33, 2100], abs: [27, 2200], asa: [30, 2100], tpu: [6, 30], nylon: [40, 1800], pa12: [32, 1700], resin: [40, 2500], pom: [60, 2900], acrylic: [60, 3200],
  plastic: [35, 2400], polycarbonate: [60, 2400], pvc: [45, 3000], aluminum: [200, 69000], aluminium: [200, 69000], aluminum_6061: [275, 69000], steel: [250, 200000],
  stainless: [215, 193000], stainless_304: [215, 193000], brass: [200, 100000], copper: [70, 117000], iron: [200, 100000], cast_iron: [150, 100000], titanium: [880, 114000],
  zinc: [150, 100000], plywood: [30, 8000], mdf: [15, 3000], wood: [40, 10000], oak: [50, 12000], pine: [35, 9000], beech: [50, 14000], walnut: [45, 11000],
  carbon_fiber: [600, 70000], rubber: [15, 10], silicone: [6, 5], glass: [30, 70000], ceramic: [100, 70000], felt: [1, 1], cork: [1, 20], leather: [10, 100]
};
export const BRITTLE = new Set(['glass', 'ceramic', 'acrylic', 'cast_iron', 'resin']);
export const PRINTED = new Set(['pla', 'petg', 'abs', 'asa', 'tpu', 'nylon', 'pa12', 'resin']);
const FLUIDS = { water: [1000, 0.001], air: [1.2, 1.8e-5], oil: [870, 0.03], olive_oil: [911, 0.056], cooking_oil: [911, 0.056], petrol: [740, 0.0006], milk: [1030, 0.002], blood: [1060, 0.0035] };
const G = 9.81;

// A quantity as given ("20 kg", "5 bar", "3 N·m", "12 L/min", or a plain number in the unit of its kind) in the
// engine's units.
export const quantity = (v, kind) => {
  if (typeof v === 'number') return kind === 'torque' ? v * 1000 : kind === 'pressure' ? v * 0.1 : v;
  const m = /^\s*(-?[\d.]+)\s*([a-zA-Z/·.³0-9 ]*)\s*$/.exec(String(v ?? ''));
  if (!m) return NaN;
  const x = Number(m[1]), u = m[2].toLowerCase().replace(/\s+/g, '').replace('·', '').replace('.', '');
  const units = {
    n: 1, kn: 1000, kg: G, g: G / 1000, lb: 4.448, lbs: 4.448, kgf: G, t: G * 1000,
    mpa: 1, kpa: 0.001, pa: 1e-6, bar: 0.1, mbar: 1e-4, psi: 0.006895, atm: 0.1013,
    nm: 1000, nmm: 1, kgm: G * 1000, kgcm: G * 10, lbft: 1356,
    'l/min': 1, 'lmin': 1, 'l/s': 60, 'ml/s': 0.06, 'ml/min': 0.001, 'm3/h': 1000 / 60, 'm³/h': 1000 / 60, gpm: 3.785, 'l/h': 1 / 60
  };
  return u === '' ? quantity(x, kind) : units[u] !== undefined ? x * units[u] : NaN;
};

const roundOf = (s) => {
  const pairs = [[0, 1, 2], [0, 2, 1], [1, 2, 0]].map(([i, j, k]) => ({ i, j, k, off: Math.abs(s[i] - s[j]) / Math.max(s[i], s[j]) })).sort((a, b) => a.off - b.off);
  return pairs[0].off < 0.08 ? { d: (s[pairs[0].i] + s[pairs[0].j]) / 2, along: pairs[0].k, across: [pairs[0].i, pairs[0].j] } : null;
};
const AXIS = { x: 0, y: 1, z: 2, down: 2, up: 2, sideways: 0, across: 0, left: 0, right: 0, front: 1, back: 1 };
const fmt = (v, d = 2) => (Math.abs(v) >= 100 ? Math.round(v).toLocaleString('en-GB') : +v.toPrecision(3)).toString().replace(/^(-?\d+\.\d{0,})$/, (x) => (+(+x).toFixed(d)).toString());

// One load on one part: the check, its numbers and what would pass.
export const strengthOf = (load, part) => {
  const mat = STRENGTH[String(part.material || 'pla').toLowerCase()] || STRENGTH.pla, [yieldS, E] = mat;
  const s = part.size, rd = roundOf(s), name = part.name;
  const given = (k) => load[k] !== undefined && load[k] !== null && load[k] !== '';
  const force = given('force') ? quantity(load.force, 'force') : given('mass') ? quantity(typeof load.mass === 'number' ? `${load.mass} kg` : load.mass, 'force') : given('weight') ? quantity(typeof load.weight === 'number' ? `${load.weight} kg` : load.weight, 'force') : NaN;
  const pressure = given('pressure') ? quantity(load.pressure, 'pressure') : NaN, torque = given('torque') ? quantity(load.torque, 'torque') : NaN, flow = given('flow') ? quantity(load.flow, 'flow') : NaN;
  let kind = String(load.kind || load.check || '').toLowerCase();
  const k = AXIS[String(load.direction || 'down').toLowerCase()] ?? 2;
  const lengthOf = (axis) => (given('span') ? Number(load.span) : s[axis]);
  // The axis it reaches or carries the load along: given, or its longest side across the load (bend) or its longest (compress, pull).
  const alongGiven = given('along') ? AXIS[String(load.along).toLowerCase()] : undefined;
  if (!kind) kind = !isNaN(flow) ? 'flow' : !isNaN(pressure) ? 'pressure' : !isNaN(torque) ? 'torque' : /pin|bolt|screw|axle|rivet|dowel/i.test(name) ? 'shear' : ([0, 1, 2].indexOf(Math.max(...s)) === k || s[k] === Math.max(...s)) ? 'compress' : 'bend';
  kind = { bending: 'bend', beam: 'bend', cantilever: 'bend', compression: 'compress', column: 'compress', buckling: 'compress', tension: 'pull', pulling: 'pull', twist: 'torque', torsion: 'torque', fluid: 'flow' }[kind] || kind;
  const need = (what) => ({ kind, text: `${name}: give ${what} for a ${kind} check (such as ${{ force: '"force": "200 N" or "mass": "5 kg"', pressure: '"pressure": "6 bar"', torque: '"torque": "2 N·m"', flow: '"flow": "8 L/min"' }[what]}).`, sf: null });
  const result = (text, stress, limit, scaled) => { const sf = stress > 0 ? limit / stress : Infinity; return { kind, sf, text: `${text}; factor of safety ${fmt(sf)}${sf < 2 && scaled ? `: ${scaled(sf)}` : ''}.` }; };
  const sizeUp = (dim, label, power) => (sf) => `make ${label} about ${fmt(dim * Math.pow(2 / sf, 1 / power))} mm (now ${fmt(dim)}) or use a stronger material`;
  // The part's real cross-section along an axis: its volume over its length, so holes and hollows count.
  const areaAlong = (axis) => part.volume / s[axis];
  const tubeOf = (d, A) => { const ri2 = Math.max(0, d * d / 4 - A / Math.PI); return { ro: d / 2, ri: Math.sqrt(ri2) }; };
  if (kind === 'bend') {
    if (isNaN(force)) return need('force');
    const L0 = alongGiven !== undefined && alongGiven !== k ? alongGiven : [0, 1, 2].filter((a) => a !== k).sort((a, b) => s[b] - s[a])[0], j = 3 - k - L0, L = lengthOf(L0);
    const ends = /both|two|supported|simply/i.test(String(load.held || load.ends || '')), at = String(load.at || 'end').toLowerCase(), spread = /spread|even|uniform|along/.test(at);
    let I, c, dimLabel, dim, power;
    if (rd && rd.along === L0) { const t = tubeOf(rd.d, areaAlong(L0)); I = Math.PI * (t.ro ** 4 - t.ri ** 4) / 4; c = t.ro; dim = rd.d; dimLabel = `${name}'s diameter`; power = 3; }
    // A section counts as a plate as wide as the part and as thick as its real area allows: exact for plates and solid bars, safe for ribbed ones.
    else { const b = s[j], h = Math.min(s[k], areaAlong(L0) / b); I = b * h ** 3 / 12; c = h / 2; dim = h; dimLabel = `${name} ${['wider', 'deeper', 'thicker'][k]} in the load's direction`; power = 2; }
    const M = ends ? (spread ? force * L / 8 : force * L / 4) : (spread ? force * L / 2 : force * L);
    const defl = ends ? (spread ? 5 * force * L ** 3 / (384 * E * I) : force * L ** 3 / (48 * E * I)) : (spread ? force * L ** 3 / (8 * E * I) : force * L ** 3 / (3 * E * I));
    const sigma = M * c / I, out = result(`${name} bends under ${fmt(force)} N ${spread ? 'spread along' : ends ? 'at the middle of' : 'at the end of'} its ${fmt(L)} mm ${ends ? 'span, held at both ends' : 'reach, held at one end'}: ${fmt(sigma)} MPa against ${fmt(yieldS)} MPa for ${part.material || 'pla'}, and it sags ${fmt(defl)} mm`, sigma, yieldS, sizeUp(dim, dimLabel, power));
    if (defl > L / 100) out.text += ` It sags more than ${fmt(L / 100)} mm (a hundredth of its length), which shows: a deeper section stiffens it most.`;
    return out;
  }
  if (kind === 'compress' || kind === 'pull') {
    if (isNaN(force)) return need('force');
    const ax = alongGiven !== undefined ? alongGiven : [0, 1, 2].sort((a, b) => s[b] - s[a])[0], L = lengthOf(ax), A = areaAlong(ax), sigma = force / A;
    if (kind === 'pull') return result(`${name} is pulled by ${fmt(force)} N through ${fmt(A)} mm² of section: ${fmt(sigma)} MPa against ${fmt(yieldS)} MPa`, sigma, yieldS, (sf) => `give it about ${fmt(A * 2 / sf)} mm² of section`);
    let I, dim, label;
    if (rd && rd.along === ax) { const t = tubeOf(rd.d, A); I = Math.PI * (t.ro ** 4 - t.ri ** 4) / 4; dim = rd.d; label = `${name}'s diameter`; }
    else { const w = Math.max(...[0, 1, 2].filter((x) => x !== ax).map((x) => s[x])), t = Math.min(A / w, Math.min(...[0, 1, 2].filter((x) => x !== ax).map((x) => s[x]))); I = w * t ** 3 / 12; dim = t; label = `${name}'s thinner side`; }
    const K = { fixed: 0.5, both: 1, pinned: 1, free: 2, one: 2 }[String(load.ends || load.held || 'free').toLowerCase().split(/\s+/)[0]] ?? 2;
    const euler = Math.PI ** 2 * E * I / (K * L) ** 2, johnson = euler / A > yieldS / 2, crit = johnson ? A * yieldS * (1 - yieldS / (4 * (euler / A))) : euler, crush = result(`${name} carries ${fmt(force)} N down its ${fmt(L)} mm length: ${fmt(sigma)} MPa against ${fmt(yieldS)} MPa`, sigma, yieldS, (sf) => `give it about ${fmt(A * 2 / sf)} mm² of section`);
    const sfB = crit / force, buckle = `; it buckles at ${fmt(crit)} N (${johnson ? 'Johnson, a short column' : 'Euler'}, ${K === 2 ? 'free at the top' : K === 1 ? 'pinned at both ends' : 'fixed at both ends'}), factor ${fmt(sfB)}${sfB < 2 ? `: make ${label} about ${fmt(dim * Math.pow(2 / sfB, 0.25))} mm (now ${fmt(dim)})` : ''}`;
    return { kind, sf: Math.min(crush.sf, sfB), text: crush.text.replace(/\.$/, buckle + '.') };
  }
  if (kind === 'shear') {
    if (isNaN(force)) return need('force');
    // A pin's working diameter is its shank's, from its section, not its heads'.
    const d = rd ? Math.min(rd.d, Math.sqrt(4 * areaAlong(rd.along) / Math.PI)) : Math.min(...s), planes = /double|two|clevis|fork/i.test(String(load.planes || load.shear || '')) || Number(load.planes) === 2 ? 2 : 1, A = Math.PI * d * d / 4, tau = force / (planes * A), limit = 0.577 * yieldS;
    return result(`${name} (Ø${fmt(d)} mm) is sheared by ${fmt(force)} N across ${planes === 2 ? 'two faces (in a clevis)' : 'one face'}: ${fmt(tau)} MPa against ${fmt(limit)} MPa in shear`, tau, limit, sizeUp(d, `${name}'s diameter`, 2));
  }
  if (kind === 'torque') {
    if (isNaN(torque)) return need('torque');
    const limit = 0.577 * yieldS;
    if (rd) { const t = tubeOf(rd.d, areaAlong(rd.along)), J = Math.PI * (t.ro ** 4 - t.ri ** 4) / 2, tau = torque * t.ro / J; return result(`${name} (Ø${fmt(rd.d)} mm${t.ri > 0.5 ? `, bore ${fmt(2 * t.ri)} mm` : ''}) is twisted by ${fmt(torque / 1000)} N·m: ${fmt(tau)} MPa against ${fmt(limit)} MPa in shear`, tau, limit, sizeUp(rd.d, `${name}'s diameter`, 3)); }
    const [b, h] = [...s].sort((x, y) => x - y), tau = torque * (3 + 1.8 * b / h) / (h * b * b);
    return result(`${name} (${fmt(b)} × ${fmt(h)} mm section) is twisted by ${fmt(torque / 1000)} N·m: ${fmt(tau)} MPa against ${fmt(limit)} MPa in shear`, tau, limit, sizeUp(b, `${name}'s thinner side`, 3));
  }
  if (kind === 'pressure') {
    if (isNaN(pressure)) return need('pressure');
    if (!rd) return { kind, sf: null, text: `${name}: a pressure check needs a round part (a pipe, tube, tank or cylinder); this one is ${s.map((v) => fmt(v)).join(' × ')} mm.` };
    const t0 = tubeOf(rd.d, areaAlong(rd.along)), ri = given('wall') ? t0.ro - Number(load.wall) : t0.ri, ro = t0.ro, wall = ro - ri;
    if (wall >= ro - 0.01 || ri < 0.5) return { kind, sf: 0, text: `${name} holds pressure but has no bore: a pipe or vessel is hollow. Cut its bore (a tube, or P.shell), then check again.` };
    const sigma = pressure * (ro * ro + ri * ri) / (ro * ro - ri * ri), wallFor = (sf) => { const need2 = pressure * 2 / yieldS; return `give it a wall of about ${fmt(Math.max(wall * 2 / sf, ri * need2 / (1 - need2 > 0 ? 1 - need2 : 0.01)))} mm (now ${fmt(wall)})`; };
    return result(`${name} holds ${fmt(pressure * 10)} bar in a Ø${fmt(2 * ri)} mm bore with a ${fmt(wall)} mm wall: hoop stress ${fmt(sigma)} MPa against ${fmt(yieldS)} MPa`, sigma, yieldS, wallFor);
  }
  if (kind === 'flow') {
    if (isNaN(flow)) return need('flow');
    const [rho, mu] = FLUIDS[String(load.fluid || 'water').toLowerCase()] || FLUIDS.water;
    if (!rd) return { kind, sf: null, text: `${name}: a flow check needs a round bore (a pipe, tube or nozzle).` };
    const t = tubeOf(rd.d, areaAlong(rd.along)), D = given('bore') ? Number(load.bore) : 2 * t.ri;
    if (D < 0.5) return { kind, sf: 0, text: `${name} carries ${load.fluid || 'water'} but has no bore: make it a tube.` };
    const L = given('length') ? Number(load.length) : s[rd.along], Q = flow / 60000 * 1e9, A = Math.PI * D * D / 4, v = Q / A / 1000, Re = rho * v * (D / 1000) / mu;
    const eps = /steel|iron|zinc/.test(String(part.material)) ? 0.045 : 0.0015, f = Re < 2300 ? 64 / Re : Math.pow(-1.8 * Math.log10(Math.pow(eps / D / 3.7, 1.11) + 6.9 / Re), -2);
    const dp = f * (L / D) * rho * v * v / 2, fast = (load.fluid || 'water') === 'air' ? 15 : 2, Dfor = Math.sqrt(4 * (Q / 1e9) / (Math.PI * fast * 0.75)) * 1000;
    return { kind, sf: null, text: `${name} carries ${fmt(flow)} L/min of ${load.fluid || 'water'} through a Ø${fmt(D)} mm bore: ${fmt(v)} m/s, Reynolds ${fmt(Re)} (${Re < 2300 ? 'laminar' : Re < 4000 ? 'between laminar and turbulent' : 'turbulent'}), losing ${Re >= 2300 && Re < 4000 ? `between ${fmt(64 / Re * (L / D) * rho * v * v / 2 / 1000)} and ${fmt(dp / 1000)} kPa (the friction between laminar and turbulent flow cannot be known closely)` : `${fmt(dp / 1000)} kPa`} over its ${fmt(L)} mm${v > fast ? `. ${fmt(v)} m/s is fast for ${load.fluid || 'water'} (noise, wear and loss grow with speed squared): a bore of about ${fmt(Dfor)} mm brings it to ${fmt(fast * 0.75)} m/s` : ''}.`, slow: v > fast };
  }
  return { kind, sf: null, text: `${name}: "${load.kind}" is not a check Solidline makes; use bend, compress, pull, shear, torque, pressure or flow.` };
};

// Whether it stands: the centre of mass over the footprint of the parts on the ground, and how far it tips first.
export const stabilityOf = (facts) => {
  const parts = (facts.parts || []).filter((p) => p.mass > 0 && p.size && p.min);
  if (parts.length < 2) return null;
  // It stands on its lowest parts that are not fasteners poking through (a pin or bolt end is not a foot).
  const standing = parts.filter((p) => !/pin|bolt|screw|nut|rivet|washer|axle|dowel/i.test(p.name));
  const ground = standing.length ? standing : parts, low = Math.min(...ground.map((p) => p.min[2])), feet = ground.filter((p) => p.min[2] <= low + 2);
  const m = parts.reduce((t, p) => t + p.mass, 0), com = [0, 1, 2].map((k) => parts.reduce((t, p) => t + p.mass * (p.min[k] + p.size[k] / 2), 0) / m);
  const lo = [0, 1].map((k) => Math.min(...feet.map((p) => p.min[k]))), hi = [0, 1].map((k) => Math.max(...feet.map((p) => p.min[k] + p.size[k])));
  // The footprint is the outline round the feet (a tripod's is a triangle, not its bounding box): the distance from the
  // centre of mass to its nearest edge, negative when outside.
  const pts = feet.flatMap((f) => [[f.min[0], f.min[1]], [f.min[0] + f.size[0], f.min[1]], [f.min[0], f.min[1] + f.size[1]], [f.min[0] + f.size[0], f.min[1] + f.size[1]]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const q of pts) { while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), q) <= 0) lower.pop(); lower.push(q); }
  for (const q of [...pts].reverse()) { while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), q) <= 0) upper.pop(); upper.push(q); }
  const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)];
  const margin = hull.length < 3 ? Math.min(com[0] - lo[0], hi[0] - com[0], com[1] - lo[1], hi[1] - com[1]) : Math.min(...hull.map((a, i) => { const b = hull[(i + 1) % hull.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return cross(a, b, [com[0], com[1]]) / len; }));
  const height = com[2] - low;
  if (margin <= 0) return { tips: true, text: `It falls over: its centre of mass, at [${com.map((v) => fmt(v)).join(', ')}], is outside the footprint of the parts it stands on (${fmt(hi[0] - lo[0])} × ${fmt(hi[1] - lo[1])} mm). Widen or weight the base, or move the heavy parts over it.` };
  const angle = Math.atan2(margin, height) * 180 / Math.PI;
  return { tips: false, angle, text: `It stands: centre of mass ${fmt(height)} mm up, ${fmt(margin)} mm inside the edge of its footprint, so it tips only past ${fmt(angle)}°${angle < 10 ? ' (easily knocked over: widen or weight the base)' : ''}.` };
};

// The plan's loads checked, as report lines, faults (factor under 2) and breaks (under 1).
export const physicsOf = (plan, facts) => {
  const loads = [].concat(plan?.loads || []).filter((l) => l && typeof l === 'object');
  const lines = [], faults = [], breaks = [];
  for (const load of loads) {
    const part = (facts.parts || []).find((p) => p.name === String(load.part));
    if (!part) { faults.push(`The plan's load is on ${load.part}, but there is no part ${load.part}.`); continue; }
    const r = strengthOf(load, part);
    lines.push(`Strength: ${r.text}`);
    // Brittle materials break without warning, so they are held to a factor of 3, not 2.
    const least = BRITTLE.has(String(part.material || '').toLowerCase()) ? 3 : 2;
    if (r.sf !== null && r.sf < 1) breaks.push(`Breaks: ${r.text}`);
    else if (r.sf !== null && r.sf < least) faults.push(`Too weak${least === 3 ? ' for a brittle material (it needs a factor of 3)' : ''}: ${r.text}`);
  }
  const stand = plan && (loads.length || plan.works) ? stabilityOf(facts) : null;
  if (stand) { lines.push(stand.text); if (stand.tips) faults.push(stand.text); }
  return { lines, faults, breaks };
};

export const reportOf = ({ facts, plan, size, parts, form, described = {}, assumed = [] }) => {
  const n = round;
  const measured = facts.parts.map((p) => `${p.name}: ${p.size.map(n).join(' × ')} mm, ${p.watertight ? `watertight, ${n(p.volume)} mm³${p.mass ? `, ${n(p.mass)} g of ${p.material}` : ''}` : 'NOT watertight'}${p.pieces > 1 ? `, ${p.pieces} separate pieces` : ''}${p.genus > 0 ? `, ${p.genus} ${p.genus === 1 ? 'hole' : 'holes'} through` : ''}${p.cuts ? `; cut: ${p.cuts}` : ''}`);
  const crossing = facts.pairs.filter((p) => p.is === 'CROSSING');
  // A part wholly within another's outline (a bulb in a shade, a motor in a housing) needs that one hollow round it.
  const byName = (name) => (facts.parts || []).find((q) => q.name === name);
  const within = (X, Y) => X && Y && [0, 1, 2].every((k) => X.min[k] >= Y.min[k] - 0.5 && X.min[k] + X.size[k] <= Y.min[k] + Y.size[k] + 0.5);
  // Only a part mostly buried in the other counts, and never a fastener, which needs its hole cut instead.
  const FASTENS = /pin|bolt|screw|nut|washer|rivet|axle|shaft|dowel|key|stud|thread/i;
  const buried = (X, Y, p) => within(X, Y) && [0, 1, 2].every((k) => X.size[k] < Y.size[k] - 2) && !FASTENS.test(X.name) && X.volume > 0 && p.overlap >= 0.6 * X.volume;
  const fixedTogether = (a, b) => (facts.motion?.joints || []).some((j) => j.kind === 'fix' && ((j.parent === a && j.child === b) || (j.parent === b && j.child === a)));
  const insideOf = (p) => (fixedTogether(p.a, p.b) ? null : buried(byName(p.a), byName(p.b), p) ? [p.a, p.b] : buried(byName(p.b), byName(p.a), p) ? [p.b, p.a] : null);
  const motion = motionReport(facts.motion);
  const planned = planFaults({ parts, size, form }, facts);
  const shell = [...engineeringFaults(plan, facts, facts.motion).filter((fault) => /^Note: /.test(fault)), ...planned.filter((fault) => /thin shell/.test(fault)).map((fault) => `Note: ${fault.replace(/, but a (\w+) is a thin shell\. Hollow it:/, '. If this $1 should be a thin shell, hollow it:')}`), ...planned.filter((fault) => /^Note: /.test(fault)), ...(assumed || []).map((one) => `Assumed: ${one}.`)];
  const engineered = engineeringFaults(plan, facts, facts.motion);
  const physics = physicsOf(plan, facts);
  // A thin part standing well out past everything else with nothing on its end (a bare shaft out of a pepper mill's top,
  // so it reads as a syringe): real objects end it in a knob, cap or handle, or keep it inside.
  const bare = [];
  for (const p of facts.parts || []) {
    const others = facts.parts.filter((o) => o !== p);
    if (!others.length) continue;
    for (let k = 0; k < 3; k++) {
      const across = Math.max(...[0, 1, 2].filter((m) => m !== k).map((m) => p.size[m]));
      if (!(p.size[k] >= 4 * across)) continue;
      const lo = Math.min(...others.map((o) => o.min[k])), hi = Math.max(...others.map((o) => o.min[k] + o.size[k])), span = hi - lo || 1;
      for (const [out, end, sign] of [[p.min[k] + p.size[k] - hi, p.min[k] + p.size[k], 1], [lo - p.min[k], p.min[k], -1]]) {
        if (out <= Math.max(10, 0.2 * span)) continue;
        const capped = others.some((o) => [0, 1, 2].every((m) => (m === k ? o.min[m] <= end + 2 && o.min[m] + o.size[m] >= end - 2 : o.min[m] <= p.min[m] + p.size[m] && o.min[m] + o.size[m] >= p.min[m])));
        if (!capped) bare.push(`${p.name} sticks out ${n(out)} mm ${sign > 0 ? ['past', 'behind', 'above'][k] : ['before', 'in front of', 'below'][k]} the rest of the object with nothing on its end, so the object does not read as what it is: end it in the part a real one has there (a knob, a cap, a handle, a nut), or shorten it.`);
      }
    }
  }
  const once = [...bare, ...(form ? formFaults(facts.relations, facts.pairs) : joinFaults(parts, facts.parts, facts.pairs)), ...planned.filter((fault) => !/thin shell/.test(fault) && !/^Note: /.test(fault)), ...motion.faults, ...engineered.filter((fault) => !/^Note: /.test(fault)), ...physics.faults];
  const always = [
    ...facts.parts.filter((p) => !p.watertight).map((p) => `${p.name} is not a closed solid.`),
    ...physics.breaks,
    // Two parts that pass into each other where they stand (a wheel up through its plate) are not one whole object; a
    // fastener in a part with no hole for it, or a sliver of overlap, is said below as a note instead.
    ...crossing.filter((p) => !insideOf(p) && !fixedTogether(p.a, p.b) && !FASTENS.test(p.a) && !FASTENS.test(p.b) && p.overlap > Math.max(50, 0.05 * Math.min(byName(p.a)?.volume || Infinity, byName(p.b)?.volume || Infinity))).map((p) => `${p.a} and ${p.b} pass into each other where they stand (${n(p.overlap)} mm³ shared): move one so they meet face to face, or cut the room one needs out of the other.`),
    ...crossing.filter(insideOf).map((p) => { const [inner, outer] = insideOf(p); return `${inner} sits inside ${outer}, which is solid there (${n(p.overlap)} mm³ shared): make ${outer} hollow round it ({"do": "hollow", "part": "${outer}", "wall": 2, "open": "bottom"}, or P.shell in a script), or cut ${inner}'s space out of ${outer}, so ${inner} has room.`; }),
    ...facts.floating.map((name) => { const near = facts.near?.[name]; return near && near.gap > 0 ? `${name} touches no other part: it floats ${n(near.gap)} mm from ${near.part}. Move it by .move(${near.move.join(', ')}), or place it with P.place against the part it sits on.` : `${name} touches no other part: it floats. Place it with P.place against the part it sits on.`; })
  ];
  const notes = [...motion.notes, ...shell, ...facts.parts.filter((p) => p.missed).map((p) => `Note: a cut in ${p.name} removed nothing: its cutter misses the part, usually because it was placed (moved or turned) differently from the part. Place the cutter where the hole should be.`), ...facts.parts.filter((p) => p.pieces > 1).map((p) => `${p.name} is ${p.pieces} separate pieces. Right for a set (three legs), wrong if they were meant to be joined.`), ...crossing.filter((p) => !insideOf(p)).map((p) => `${p.a} and ${p.b} pass into each other (${n(p.overlap)} mm³). If one goes through the other, cut its hole first: the larger = P.cut(the larger, the one through it), before P.part, and they then only touch; otherwise move one so they only touch.`)];
  const looks = facts.views ? ['How it looks (# is solid; compare it with the object asked for and its photograph, if one was looked up):', ...VIEW_ORDER.filter((one) => facts.views[one]).map((one) => `${one[0].toUpperCase()}${one.slice(1)}, ${n(facts.views[one].width)} × ${n(facts.views[one].height)} mm:\n${facts.views[one].grid}`)] : [];
  const head = `Overall ${facts.size.map(n).join(' × ')} mm (x × y × z), ${facts.parts.length} ${facts.parts.length === 1 ? 'part' : 'parts'}:`;
  const details = always.length || once.length ? [] : detailNotes(plan, facts, described);
  return { always, once, notes, head, measured, motionLines: [...motion.lines, ...physics.lines], looks, details, critic: CRITIC, play: motion.play };
};

// The report as one text, for an agent reading the command's output.
export const reportText = (result) => {
  if (result.error) return `Nothing was built: ${result.error}${result.line ? ` (line ${result.line})` : ''}`;
  const r = result.report, faults = [...r.always, ...r.once];
  return [
    faults.length ? `Not built right yet. ${faults.length} to fix in ${result.name}:` : `Built ${result.name}; files in ${result.out || 'output'}: ${result.files.join(', ')}.`,
    ...faults, r.head, ...r.measured, ...r.motionLines, ...r.notes, ...r.looks,
    ...(r.details.length ? ['Details the real object has that this lacks (add the ones that matter):', ...r.details.map((d) => `- ${d}`)] : []),
    ...(faults.length ? ['Fix these, run it again, and read the report again.'] : [r.critic])
  ].join('\n');
};

const argsOf = (argv) => {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a.startsWith('--')) o[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; else o._.push(a); }
  return o;
};
export const main = async (argv = process.argv.slice(2)) => {
  const o = argsOf(argv);
  const [command, file] = o._;
  if (command !== 'build' || !file) { console.log('Usage: node solid.mjs build <object.js | object.json> [--name x] [--plan plan.json] [--size "w x d x h"] [--parts "lines"] [--out output]'); return 2; }
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  let form = null, plan = null;
  if (/\.json$/i.test(file) || /^\s*\{/.test(text)) { try { form = JSON.parse(text); } catch (e) { console.log(`Nothing was built: the form is not JSON (${e.message}).`); console.log(`SOLID ${JSON.stringify({ error: `the form is not JSON (${e.message})` })}`); return 1; } }
  if (o.plan) { try { plan = JSON.parse(fs.readFileSync(o.plan, 'utf8')); } catch (e) { console.log(`The plan is not JSON (${e.message}); building without it.`); } }
  if (form?.plan && !plan) plan = form.plan;
  // Ready-made parts (CadSmith's library, built beside this command) come as STL files: each is read into triangles.
  for (const st of form?.steps || []) if (st && st.shape === 'mesh' && st.meshFile) { try { st.mesh = readStl(fs.readFileSync(st.meshFile)); } catch (e) { st.meshProblem = String(e && e.message || e); } }
  const name = String(o.name || form?.name || path.basename(file).replace(/\.\w+$/, '')).replace(/[^\w.-]+/g, '_');
  const slipped = form ? null : slips(text), source = slipped ? slipped.code : null;
  const planned = plan?.parts && typeof plan.parts === 'object' ? Object.values(plan.parts).flat().map(String).join('\n') : '';
  const result = await build({ source, form, name, plan, size: o.size || form?.size || plan?.size || '', parts: o.parts || planned, out: o.out || 'output', preview: o.preview || null, stripped: slipped?.stripped || Number(o.stripped) || 0 });
  result.out = o.out || 'output';
  // A picture of the drawing, for a model that can see to set beside the photograph (only where Chromium is there).
  if (o.look && !result.error) {
    try {
      const svg = path.resolve(o.out || 'output', `${name}-drawing.svg`);
      if (fs.existsSync(svg)) execFileSync('chromium', ['--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--window-size=1100,800', `--screenshot=${path.resolve(o.look)}`, pathToFileURL(svg).href], { stdio: 'ignore', timeout: 30000 });
    } catch { /* no picture: the text views still say how it looks */ }
  }
  console.log(reportText(result));
  console.log(`SOLID ${JSON.stringify(result.error ? { error: result.error, line: result.line ?? null, unreadable: !!result.unreadable } : { name: result.name, files: result.files, size: result.facts.size, parts: result.facts.parts, report: { ...result.report, play: undefined } })}`);
  return result.error ? 1 : 0;
};
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().then((code) => process.exit(code), (e) => { console.log(`SOLID ${JSON.stringify({ error: String(e && e.message || e) })}`); process.exit(1); });
