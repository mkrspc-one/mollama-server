"""mollama_shapes: turns a JSON description of an object into CAD parts and organic meshes
with colours and textures.

Run:  python mollama_shapes.py spec.json   (writes into ./output/)
Writes <name>.step (CAD parts only), <name>.stl (everything), <name>.glb (everything, y-up, mm).
Prints one line:  SHAPES {json}

SPEC
{ "name": "mug",
  "steps": [ step, step, ... ],
  "materials": { "<part>": {"preset": "...", "color": "#rrggbb", "texture": "...",
                            "roughness": 0..1, "metal": 0..1, "alpha": 0..1, "scale": number} } }
Units mm, z up. front looks from -y, left is -x, right is +x, back is +y.

MAKE step  {"make": "<part name>", "shape": "<shape>", ...fields, placement}
  Placement (any make): "at":[x,y,z], "turn":[rx,ry,rz] degrees (before moving), or
  "on":{"part":"body","face":"top|bottom|left|right|front|back","offset":[dx,dy,dz]}
  (the new part's base is put against that face of an existing part, centred).
  box, cylinder, cone, tube, turned, extruded, stations, along, surface, organic: x/y centred on "at",
  base on at.z. sphere and torus: centred on "at". turned/extruded/stations/along/surface keep the
  coordinates given in the spec, then move by "at".
  box {size:[x,y,z]}   cylinder {radius,height}   sphere {radius}   cone {bottom,top,height}
  torus {major,minor}  tube {outer,inner,height}
  turned {outline:[[r,z],...], smooth:bool, sharp:[point numbers from 0]}  revolved about z
  extruded {outline:[[x,y],...], smooth:bool, depth}
  stations {axis:"x|y|z", sections:[{at, shape:"circle|oval|rect|rounded", size:[w,h] (circle [d]),
            offset:[du,dv]}]}   u,v: axis x -> (y,z), axis y -> (x,z), axis z -> (x,y)
  along {path:{points:[[x,y,z],...], smooth:bool} or {arc:{from,through,to}},
         section:{circle:[d]} | {oval:[w,h]} | {rect:[w,h]} | {rounded:[w,h,r]}}
  surface {size:[x,y], heights:[[z,...],...] (rows run along y, values along x), thickness}
  script {code: a build123d script that sets part to the solid it makes; "from build123d import *" is done}
  organic {blobs:[{shape:"sphere|ellipsoid|capsule|box|torus", at:[x,y,z], size:[...], turn:[..], carve:bool}],
           smooth: mm, detail:"low|medium|high"}
     sizes: sphere [radius]; ellipsoid [rx,ry,rz] radii; capsule [radius,length] along z;
     box [x,y,z]; torus [major,minor] around z.
DO step  {"do": "<operation>", ...fields}
  hollow {part, wall, open:[faces]}     blend {parts:[...], radius, into}   join {parts, into}
  cut {from, with:[parts]}              round {part, radius, where}   chamfer {part, size, where}
     where: all|top|bottom|vertical|joins
  holes {part, face, diameter, depth|"through", at:[[u,v],..] | grid:{count:[nu,nv],spacing:[su,sv]}
         | around:{count,radius}}       (u,v measured from the face centre)
  row {part, count, spacing:[dx,dy,dz]}   around {part, count, axis:"x|y|z", radius}
  mirror {part, plane:"yz|xz|xy", keep:bool}
     row/around/mirror fuse the copies into the part; add "separate":true to make new parts
     named <part>_2, <part>_3 ...
  knurl {part, face:"side"|top..., pitch, depth, style:"diamond|straight", from, to}
  ribs {part, count, depth, width, axis, face}   text {part, face, text, size, depth, raised, font}
  studs {part, face, grid:{count,spacing}, diameter, height}   seam {part, at_z, depth, width}
Materials: presets steel, brushed steel, aluminium, brass, copper, gold, chrome, black plastic,
white plastic, colored plastic, rubber, oak, walnut, pine, bamboo, ceramic, porcelain, glass,
concrete, stone, marble, fabric, leather, paper, cardboard, wax. textures: woodgrain, brushed,
fabric, leather, stone, marble, speckle, knit, none. A part made by blend/join/row also uses the
material of any part that went into it.
"""
import sys, os, json, math, re, time, traceback

REAL_STDOUT = sys.stdout
sys.stdout = sys.stderr

import numpy as np
import trimesh
from PIL import Image
import build123d as b


class SpecError(Exception):
    pass


T0 = time.time()
CUR = {"n": 0, "label": "", "used": set()}
WARN = []


def warn(msg):
    if msg not in WARN:
        WARN.append(msg)


def fail(msg):
    if CUR["n"]:
        raise SpecError(f"step {CUR['n']} ({CUR['label']}): {msg}")
    raise SpecError(msg)


# ---------------------------------------------------------------- reading fields

def isnum(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def has(st, key):
    CUR["used"].add(key)
    return key in st and st[key] is not None


def getnum(st, key, default=None, gt=None, ge=None):
    CUR["used"].add(key)
    v = st.get(key)
    if v is None:
        if default is None:
            fail(f"needs '{key}' (a number)")
        return default
    if not isnum(v):
        fail(f"'{key}' must be a number")
    if gt is not None and v <= gt:
        fail(f"'{key}' must be bigger than {gt}")
    if ge is not None and v < ge:
        fail(f"'{key}' must be at least {ge}")
    return float(v)


def getint(st, key, default=None, ge=1):
    v = getnum(st, key, default, ge=ge)
    if abs(v - round(v)) > 1e-9:
        fail(f"'{key}' must be a whole number")
    return int(round(v))


def getvec(st, key, n, default=None, positive=False):
    CUR["used"].add(key)
    v = st.get(key)
    if v is None:
        if default is None:
            fail(f"needs '{key}' (a list of {n} numbers)")
        return list(default)
    return tovec(v, n, key, positive)


def tovec(v, n, key, positive=False):
    if not isinstance(v, (list, tuple)) or len(v) != n or not all(isnum(x) for x in v):
        fail(f"'{key}' must be a list of {n} numbers")
    if positive and any(x <= 0 for x in v):
        fail(f"every number in '{key}' must be bigger than 0")
    return [float(x) for x in v]


def getpts(st, key, n, minimum):
    CUR["used"].add(key)
    v = st.get(key)
    if not isinstance(v, list) or len(v) < minimum:
        fail(f"needs '{key}' (a list of at least {minimum} points, each with {n} numbers)")
    out = []
    for i, p in enumerate(v):
        if not isinstance(p, (list, tuple)) or len(p) != n or not all(isnum(x) for x in p):
            fail(f"point {i} of '{key}' must be a list of {n} numbers")
        out.append([float(x) for x in p])
    return out


def getstr(st, key, choices=None, default=None):
    CUR["used"].add(key)
    v = st.get(key)
    if v is None:
        if default is None:
            fail(f"needs '{key}'" + (f" ({', '.join(choices)})" if choices else ""))
        return default
    if not isinstance(v, str):
        fail(f"'{key}' must be text")
    v = v.strip().lower() if choices else v
    if choices and v not in choices:
        fail(f"'{key}' must be one of {', '.join(choices)}")
    return v


def getbool(st, key, default):
    CUR["used"].add(key)
    v = st.get(key, default)
    if not isinstance(v, bool):
        fail(f"'{key}' must be true or false")
    return v


FACES = {"top": (2, 1), "bottom": (2, -1), "left": (0, -1), "right": (0, 1), "front": (1, -1), "back": (1, 1)}


def getface(st, key="face", default=None, extra=()):
    ch = list(FACES) + list(extra)
    return getstr(st, key, ch, default)


# ---------------------------------------------------------------- parts

class Part:
    def __init__(self, name, engine, shape=None, mesh=None, kind="box"):
        self.name = name
        self.engine = engine
        self.shape = shape
        self.mesh = mesh
        self.kind = kind
        self.aliases = []
        self.joinpts = []

    def geom(self):
        return self.shape if self.engine == "cad" else self.mesh

    def set(self, g):
        if self.engine == "cad":
            self.shape = g
        else:
            self.mesh = g


PARTS = {}


def getpart(st, key, cad=True):
    CUR["used"].add(key)
    nm = st.get(key)
    if not isinstance(nm, str):
        fail(f"needs '{key}' (the name of a part)")
    if nm not in PARTS:
        have = ", ".join(PARTS) or "none yet"
        fail(f"no part named '{nm}' (parts so far: {have})")
    p = PARTS[nm]
    if cad and p.engine != "cad":
        fail(f"'{nm}' is an organic part and this step only works on CAD parts")
    return p


def getparts(st, key, cad=True, minimum=1):
    CUR["used"].add(key)
    v = st.get(key)
    if not isinstance(v, list) or len(v) < minimum or not all(isinstance(x, str) for x in v):
        fail(f"'{key}' must be a list of at least {minimum} part names")
    out = []
    for nm in v:
        if nm not in PARTS:
            fail(f"no part named '{nm}' (parts so far: {', '.join(PARTS) or 'none yet'})")
        if cad and PARTS[nm].engine != "cad":
            fail(f"'{nm}' is an organic part and this step only works on CAD parts")
        if PARTS[nm] in out:
            fail(f"'{nm}' is listed twice in '{key}'")
        out.append(PARTS[nm])
    return out


# ---------------------------------------------------------------- geometry basics

def V(x, y=None, z=None):
    if y is None:
        return b.Vector(*x)
    return b.Vector(x, y, z)


def bbox_of(p):
    if p.engine == "cad":
        bb = p.shape.bounding_box()
        return np.array([bb.min.X, bb.min.Y, bb.min.Z]), np.array([bb.max.X, bb.max.Y, bb.max.Z])
    return p.mesh.bounds[0].copy(), p.mesh.bounds[1].copy()


def shape_bbox(s):
    bb = s.bounding_box()
    return np.array([bb.min.X, bb.min.Y, bb.min.Z]), np.array([bb.max.X, bb.max.Y, bb.max.Z])


def solids_of(shape):
    s = list(shape.solids())
    return s


def norm(shape, what="this step"):
    s = solids_of(shape)
    s = [x for x in s if x.volume > 1e-9]
    if not s:
        fail(f"{what} left nothing solid")
    return s[0] if len(s) == 1 else b.Compound(s)


def clean(shape):
    try:
        return shape.clean()
    except Exception:
        return shape


def fuse_all(shapes):
    r = shapes[0]
    if len(shapes) > 1:
        r = r.fuse(*shapes[1:])
    return clean(r)


def vol(shape):
    return sum(abs(s.volume) for s in shape.solids())


def sane(shape):
    try:
        return len(shape.solids()) > 0 and vol(shape) > 1e-9 and shape.is_valid
    except Exception:
        return False


def translate_geom(p, v):
    if p.engine == "cad":
        return p.shape.moved(b.Location(tuple(float(x) for x in v)))
    m = p.mesh.copy()
    m.apply_translation(v)
    return m


def rotate_geom(p, axis, ang):
    ax = {"x": b.Axis.X, "y": b.Axis.Y, "z": b.Axis.Z}[axis]
    if p.engine == "cad":
        return p.shape.rotate(ax, ang)
    m = p.mesh.copy()
    vec = {"x": [1, 0, 0], "y": [0, 1, 0], "z": [0, 0, 1]}[axis]
    m.apply_transform(trimesh.transformations.rotation_matrix(math.radians(ang), vec))
    return m


def mirror_geom(p, plane):
    if p.engine == "cad":
        pl = {"yz": b.Plane.YZ, "xz": b.Plane.XZ, "xy": b.Plane.XY}[plane]
        return p.shape.mirror(pl)
    m = p.mesh.copy()
    s = np.eye(4)
    s[{"yz": 0, "xz": 1, "xy": 2}[plane], {"yz": 0, "xz": 1, "xy": 2}[plane]] = -1
    m.apply_transform(s)
    m.invert()
    return m


def place(p, st):
    turn = None
    if has(st, "turn"):
        turn = getvec(st, "turn", 3)
        for ax, a in zip("xyz", turn):
            if a:
                p.set(rotate_geom(p, ax, a))
    if has(st, "on"):
        on = st["on"]
        if not isinstance(on, dict):
            fail("'on' must be an object with 'part' and 'face'")
        tn = on.get("part")
        if not isinstance(tn, str) or tn not in PARTS:
            fail(f"'on' needs 'part' naming an existing part (parts so far: {', '.join(PARTS) or 'none yet'})")
        face = on.get("face")
        if not isinstance(face, str) or face.lower() not in FACES:
            fail("'on' needs 'face' (top, bottom, left, right, front or back)")
        ax, sg = FACES[face.lower()]
        off = tovec(on.get("offset", [0, 0, 0]), 3, "offset")
        tmin, tmax = bbox_of(PARTS[tn])
        nmin, nmax = bbox_of(p)
        shift = (tmin + tmax) / 2 - (nmin + nmax) / 2
        shift[ax] = (tmax[ax] - nmin[ax]) if sg > 0 else (tmin[ax] - nmax[ax])
        p.set(translate_geom(p, shift + np.array(off)))
    elif has(st, "at"):
        p.set(translate_geom(p, getvec(st, "at", 3)))
    return p


def pick_faces(shape, name):
    ax, sg = FACES[name]
    mn, mx = shape_bbox(shape)
    lim = mx[ax] if sg > 0 else mn[ax]
    tol = 1e-3 * float(np.linalg.norm(mx - mn)) + 1e-6
    flat, curved = [], []
    for f in shape.faces():
        fmn, fmx = shape_bbox(f)
        edge = fmx[ax] if sg > 0 else fmn[ax]
        if abs(edge - lim) > tol:
            continue
        if fmx[ax] - fmn[ax] < tol:
            flat.append(f)
        else:
            try:
                n = f.normal_at()
                if (n.X, n.Y, n.Z)[ax] * sg > 0.3:
                    curved.append(f)
            except Exception:
                pass
    return flat or curved


def face_frame(shape, name):
    mn, mx = shape_bbox(shape)
    c = (mn + mx) / 2
    ax, sg = FACES[name]
    o = c.copy()
    o[ax] = mx[ax] if sg > 0 else mn[ax]
    xdir, zdir = {
        "top": ((1, 0, 0), (0, 0, 1)), "bottom": ((1, 0, 0), (0, 0, -1)),
        "front": ((1, 0, 0), (0, -1, 0)), "back": ((-1, 0, 0), (0, 1, 0)),
        "right": ((0, 1, 0), (1, 0, 0)), "left": ((0, -1, 0), (-1, 0, 0)),
    }[name]
    return b.Plane(origin=tuple(float(x) for x in o), x_dir=xdir, z_dir=zdir), mn, mx


# ---------------------------------------------------------------- CAD makers

def mk_box(st):
    x, y, z = getvec(st, "size", 3, positive=True)
    return b.Solid.make_box(x, y, z).moved(b.Location((-x / 2, -y / 2, 0))), "box"


def mk_cylinder(st):
    r = getnum(st, "radius", gt=0)
    h = getnum(st, "height", gt=0)
    return b.Solid.make_cylinder(r, h), "round"


def mk_sphere(st):
    r = getnum(st, "radius", gt=0)
    return b.Solid.make_sphere(r), "round"


def mk_cone(st):
    r1 = getnum(st, "bottom", ge=0)
    r2 = getnum(st, "top", ge=0)
    h = getnum(st, "height", gt=0)
    if r1 == 0 and r2 == 0:
        fail("'bottom' and 'top' cannot both be 0")
    return b.Solid.make_cone(r1, r2, h), "round"


def mk_torus(st):
    ma = getnum(st, "major", gt=0)
    mi = getnum(st, "minor", gt=0)
    if mi >= ma:
        fail("'minor' must be smaller than 'major'")
    return b.Solid.make_torus(ma, mi), "round"


def mk_tube(st):
    ro = getnum(st, "outer", gt=0)
    ri = getnum(st, "inner", gt=0)
    h = getnum(st, "height", gt=0)
    if ri >= ro:
        fail("'inner' must be smaller than 'outer'")
    s = b.Solid.make_cylinder(ro, h).cut(b.Solid.make_cylinder(ri, h + 2).moved(b.Location((0, 0, -1))))
    return norm(s), "round"


def line(a, c):
    return b.Edge.make_line(V(a), V(c))


def mk_turned(st):
    pts = getpts(st, "outline", 2, 3)
    smooth = getbool(st, "smooth", False)
    sharp = set()
    if has(st, "sharp"):
        sh = st["sharp"]
        if not isinstance(sh, list) or not all(isinstance(i, int) and not isinstance(i, bool) and 0 <= i < len(pts) for i in sh):
            fail("'sharp' must be a list of point numbers from 0 to the last point of 'outline'")
        sharp = set(sh)
    if any(p[0] < 0 for p in pts):
        fail("every 'r' in 'outline' must be 0 or more")
    if all(p[0] == 0 for p in pts):
        fail("'outline' needs at least one point with r bigger than 0")
    P = [(p[0], 0.0, p[1]) for p in pts]
    edges = []
    if smooth:
        cuts = sorted({0, len(P) - 1} | sharp)
        for a, c in zip(cuts, cuts[1:]):
            seg = P[a:c + 1]
            if len(seg) == 2:
                edges.append(line(seg[0], seg[1]))
            else:
                edges.append(b.Edge.make_spline([V(q) for q in seg]))
    else:
        for a, c in zip(P, P[1:]):
            if a != c:
                edges.append(line(a, c))
    first, last = P[0], P[-1]
    path = [last]
    if last[0] > 0:
        path.append((0.0, 0.0, last[2]))
    if abs(last[2] - first[2]) > 1e-9 and (path[-1] != (0.0, 0.0, first[2])):
        path.append((0.0, 0.0, first[2]))
    if first[0] > 0:
        path.append(first)
    for a, c in zip(path, path[1:]):
        if a != c and (abs(a[0] - c[0]) + abs(a[2] - c[2])) > 1e-9:
            edges.append(line(a, c))
    try:
        face = b.Face(b.Wire(edges))
        s = b.Solid.revolve(face, 360, b.Axis.Z)
    except Exception:
        fail("'outline' could not be turned into a closed shape (points may cross each other)")
    if not sane(s):
        fail("'outline' makes a shape that crosses itself; list the points in order along one side")
    return norm(s), "round"


def mk_extruded(st):
    pts = getpts(st, "outline", 2, 3)
    smooth = getbool(st, "smooth", False)
    depth = getnum(st, "depth", gt=0)
    P = [(p[0], p[1], 0.0) for p in pts]
    try:
        if smooth:
            w = b.Wire([b.Edge.make_spline([V(q) for q in P], periodic=True)])
        else:
            w = b.Wire([line(P[i], P[(i + 1) % len(P)]) for i in range(len(P))])
        s = b.Solid.extrude(b.Face(w), b.Vector(0, 0, depth))
    except Exception:
        fail("'outline' could not be turned into a closed flat shape (points may cross each other)")
    if not sane(s):
        fail("'outline' makes a shape that crosses itself; list the points in order around the edge")
    return norm(s), "box"


SEC_N = {"circle": 2.0, "oval": 2.0, "rounded": 5.0, "rect": 14.0}


def section_points(shape, size, off, M=72):
    n = SEC_N[shape]
    a, c = (size[0] / 2, size[0] / 2) if shape == "circle" else (size[0] / 2, size[1] / 2)
    t = np.linspace(0, 2 * math.pi, M, endpoint=False)
    ct, stt = np.cos(t), np.sin(t)
    u = a * np.sign(ct) * np.abs(ct) ** (2 / n) + off[0]
    v = c * np.sign(stt) * np.abs(stt) ** (2 / n) + off[1]
    return u, v


def mk_stations(st):
    axis = getstr(st, "axis", ["x", "y", "z"])
    secs = st.get("sections")
    CUR["used"].add("sections")
    if not isinstance(secs, list) or len(secs) < 2:
        fail("needs 'sections' (a list of at least 2 sections, each with 'at', 'shape' and 'size')")
    parsed = []
    for i, s in enumerate(secs):
        if not isinstance(s, dict):
            fail(f"section {i} must be an object with 'at', 'shape' and 'size'")
        at = s.get("at")
        if not isnum(at):
            fail(f"section {i} needs 'at' (a number: where along the axis it sits)")
        shp = s.get("shape")
        if not isinstance(shp, str) or shp.lower() not in SEC_N:
            fail(f"section {i} needs 'shape' (circle, oval, rect or rounded)")
        shp = shp.lower()
        size = s.get("size")
        need = 1 if shp == "circle" else 2
        if not isinstance(size, list) or len(size) < need or not all(isnum(x) and x > 0 for x in size[:need]):
            fail(f"section {i} needs 'size' ({'[diameter]' if need == 1 else '[width, height]'}, numbers bigger than 0)")
        off = s.get("offset", [0, 0])
        if not isinstance(off, list) or len(off) != 2 or not all(isnum(x) for x in off):
            fail(f"section {i}: 'offset' must be a list of 2 numbers")
        parsed.append((float(at), shp, [float(x) for x in size], off))
    parsed.sort(key=lambda s: s[0])
    for a, c in zip(parsed, parsed[1:]):
        if abs(a[0] - c[0]) < 1e-6:
            fail("two sections have the same 'at'")
    wires = []
    for at, shp, size, off in parsed:
        u, v = section_points(shp, size, off)
        pts = []
        for uu, vv in zip(u, v):
            pts.append({"x": (at, uu, vv), "y": (uu, at, vv), "z": (uu, vv, at)}[axis])
        wires.append(b.Wire([b.Edge.make_spline([V(q) for q in pts] + [V(pts[0])])]))
    try:
        s = (b.Solid.loft if hasattr(b.Solid, "loft") else b.Solid.make_loft)(wires, ruled=False)
    except Exception:
        fail("the sections could not be joined into one solid; check that neighbouring sections are not wildly different")
    if not sane(s):
        fail("the sections make an invalid solid; try fewer, smoother sections")
    return norm(s), "box"


def profile_wire(kind, size, plane):
    if kind == "circle":
        return b.Wire.make_circle(size[0] / 2, plane)
    if kind == "oval":
        a, c = size[0] / 2, size[1] / 2
        if a >= c:
            return b.Wire.make_ellipse(a, c, plane)
        return b.Wire.make_ellipse(c, a, b.Plane(origin=plane.origin, x_dir=plane.y_dir, z_dir=plane.z_dir))
    w, h = size[0] / 2, size[1] / 2
    if kind == "rect":
        loc = [(-w, -h), (w, -h), (w, h), (-w, h)]
    else:
        r = min(size[2] if len(size) > 2 else 0.25 * min(size[0], size[1]), w - 1e-6, h - 1e-6)
        loc = []
        for cx, cy, a0 in ((w - r, h - r, 0), (-w + r, h - r, 90), (-w + r, -h + r, 180), (w - r, -h + r, 270)):
            for k in range(7):
                a = math.radians(a0 + 90 * k / 6)
                loc.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    pts = [plane.from_local_coords((x, y, 0)) for x, y in loc]
    return b.Wire.make_polygon([V(q.X, q.Y, q.Z) if hasattr(q, "X") else V(q) for q in pts], close=True)


def mk_along(st):
    CUR["used"].add("path")
    path = st.get("path")
    smooth = False
    if not isinstance(path, dict):
        fail("needs 'path' ({points:[[x,y,z],...]} or {arc:{from,through,to}})")
    if "arc" in path:
        arc = path["arc"]
        if not isinstance(arc, dict):
            fail("'path.arc' must have 'from', 'through' and 'to'")
        pts = [tovec(arc.get(k), 3, f"path.arc.{k}") for k in ("from", "through", "to")]
        edge = b.Edge.make_three_point_arc(V(pts[0]), V(pts[1]), V(pts[2]))
    elif "points" in path:
        pts = path["points"]
        if not isinstance(pts, list) or len(pts) < 2:
            fail("'path.points' needs at least 2 points")
        pts = [tovec(p, 3, f"path.points[{i}]") for i, p in enumerate(pts)]
        smooth = path.get("smooth", False) is True and len(pts) > 2
        if smooth:
            edge = b.Edge.make_spline([V(q) for q in pts])
        elif len(pts) == 2:
            edge = line(pts[0], pts[1])
        else:
            edge = None
    else:
        fail("'path' needs 'points' or 'arc'")
    CUR["used"].add("section")
    sec = st.get("section")
    if not isinstance(sec, dict):
        fail("section needs circle, oval, rect or rounded")
    kinds = [k for k in ("circle", "oval", "rect", "rounded") if k in sec]
    if len(kinds) != 1:
        fail("section needs circle, oval, rect or rounded")
    kind = kinds[0]
    need = {"circle": 1, "oval": 2, "rect": 2, "rounded": 2}[kind]
    size = sec[kind]
    if not isinstance(size, list) or len(size) < need or not all(isnum(x) and x > 0 for x in size):
        fail(f"section '{kind}' needs {'[diameter]' if need == 1 else '[width, height]' + (' and optionally a corner radius' if kind == 'rounded' else '')}, numbers bigger than 0")
    size = [float(x) for x in size]
    if edge is None:
        wire = b.Wire([line(a, c) for a, c in zip(pts, pts[1:])])
        t0 = V(pts[1]) - V(pts[0])
        origin = V(pts[0])
    else:
        wire = b.Wire([edge])
        t0 = edge.tangent_at(0)
        origin = edge.position_at(0)
    t0 = t0.normalized()
    ref = b.Vector(0, 0, 1) if abs(t0.Z) < 0.9 else b.Vector(1, 0, 0)
    xd = ref.cross(t0).normalized()
    plane = b.Plane(origin=origin, x_dir=xd, z_dir=t0)
    prof = b.Face(profile_wire(kind, size, plane))
    tries = [dict(is_frenet=False, transition=b.Transition.ROUND), dict(is_frenet=True, transition=b.Transition.ROUND),
             dict(is_frenet=False, transition=b.Transition.RIGHT)]
    s = None
    for kw in tries:
        try:
            r = b.Solid.sweep(prof, wire, **kw)
            if sane(r):
                s = r
                break
        except Exception:
            pass
    if s is None:
        fail("the section could not be swept along the path; make the path smoother or the section smaller than the bends")
    return norm(s), "round"


def mk_surface(st):
    sx, sy = getvec(st, "size", 2, positive=True)
    th = getnum(st, "thickness", gt=0)
    CUR["used"].add("heights")
    hs = st.get("heights")
    if not isinstance(hs, list) or len(hs) < 2 or not all(isinstance(r, list) and len(r) == len(hs[0]) and len(r) >= 2 for r in hs):
        fail("'heights' must be a grid: at least 2 rows, all with the same number (at least 2) of numbers")
    if not all(isnum(v) for r in hs for v in r):
        fail("'heights' must contain only numbers")
    ny, nx = len(hs), len(hs[0])
    pts = [[(-sx / 2 + sx * i / (nx - 1), -sy / 2 + sy * j / (ny - 1), float(hs[j][i])) for i in range(nx)] for j in range(ny)]
    deg = max(1, min(3, nx - 1, ny - 1))
    try:
        face = b.Face.make_surface_from_array_of_points([[V(q) for q in row] for row in pts], tol=1e-3, max_deg=deg)
    except Exception:
        fail("'heights' could not be turned into a smooth surface")
    low = float(face.bounding_box().min.Z)
    solid = None
    for d in (th, -th):
        try:
            s = b.Solid.thicken(face, d)
            if sane(s) and s.bounding_box().min.Z < low - 0.5 * th:
                solid = s
                break
        except Exception:
            continue
    if solid is None:
        fail("the surface could not be given thickness; try a smaller 'thickness' or smoother 'heights'")
    return norm(solid), "box"


def mk_script(st):
    """A part only code makes exactly: a build123d script that sets part to the solid it makes. It is placed, joined,
    coloured and checked like any other part."""
    code = getstr(st, "code")
    space = {"__name__": "shape_script"}
    exec("from build123d import *", space)
    try:
        exec(compile(code, f"step {CUR['n']} script", "exec"), space)
    except SpecError:
        raise
    except Exception as error:
        import traceback
        where = [frame for frame in traceback.extract_tb(error.__traceback__) if frame.filename.startswith("step ")]
        line = f" (script line {where[-1].lineno})" if where else ""
        fail(f"the script stopped{line}: {type(error).__name__}: {error}")
    made = space.get("part")
    if made is None:
        fail("the script must set part to the solid it makes")
    if hasattr(made, "part") and not isinstance(made, b.Shape):
        made = made.part
    if isinstance(made, (list, tuple)):
        made = b.Compound(list(made))
    if not isinstance(made, b.Shape) or not made.solids():
        fail("part must be a build123d solid (a Part, Solid or Compound with solids)")
    return made, "box"


MAKERS = {"script": mk_script, "box": mk_box, "cylinder": mk_cylinder, "sphere": mk_sphere, "cone": mk_cone, "torus": mk_torus, "tube": mk_tube,
          "turned": mk_turned, "extruded": mk_extruded, "stations": mk_stations, "along": mk_along, "surface": mk_surface}
CENTRED = {"sphere", "torus"}
CENTRE_XY = {"cylinder", "cone", "tube"}


# ---------------------------------------------------------------- organic engine

def rot_matrix(turn):
    return trimesh.transformations.euler_matrix(*[math.radians(a) for a in turn], "sxyz")[:3, :3]


def blob_info(bl, i):
    if not isinstance(bl, dict):
        fail(f"blob {i} must be an object with 'shape', 'at' and 'size'")
    shp = bl.get("shape")
    names = ("sphere", "ellipsoid", "capsule", "box", "torus")
    if not isinstance(shp, str) or shp.lower() not in names:
        fail(f"blob {i} needs 'shape' (sphere, ellipsoid, capsule, box or torus)")
    shp = shp.lower()
    at = bl.get("at", [0, 0, 0])
    at = tovec(at, 3, f"blob {i} 'at'")
    need = {"sphere": 1, "ellipsoid": 3, "capsule": 2, "box": 3, "torus": 2}[shp]
    size = bl.get("size")
    if not isinstance(size, list) or len(size) != need or not all(isnum(x) and x > 0 for x in size):
        desc = {"sphere": "[radius]", "ellipsoid": "[rx, ry, rz]", "capsule": "[radius, length]", "box": "[x, y, z]", "torus": "[major, minor]"}[shp]
        fail(f"blob {i} ({shp}) needs 'size' as {desc}, numbers bigger than 0")
    size = [float(x) for x in size]
    if shp == "torus" and size[1] >= size[0]:
        fail(f"blob {i} (torus): minor must be smaller than major")
    turn = tovec(bl.get("turn", [0, 0, 0]), 3, f"blob {i} 'turn'")
    carve = bl.get("carve", False)
    if not isinstance(carve, bool):
        fail(f"blob {i}: 'carve' must be true or false")
    R = rot_matrix(turn)
    half = {"sphere": lambda: [size[0]] * 3, "ellipsoid": lambda: size, "capsule": lambda: [size[0], size[0], max(size[1] / 2, size[0])],
            "box": lambda: [s / 2 for s in size], "torus": lambda: [size[0] + size[1], size[0] + size[1], size[1]]}[shp]()
    ext = np.abs(R) @ np.array(half)
    return dict(shape=shp, at=np.array(at), size=size, R=R, carve=carve, ext=ext)


def blob_distance(bl, X, Y, Z):
    dx, dy, dz = X - bl["at"][0], Y - bl["at"][1], Z - bl["at"][2]
    R = bl["R"]
    lx = R[0, 0] * dx + R[1, 0] * dy + R[2, 0] * dz
    ly = R[0, 1] * dx + R[1, 1] * dy + R[2, 1] * dz
    lz = R[0, 2] * dx + R[1, 2] * dy + R[2, 2] * dz
    s = bl["size"]
    sh = bl["shape"]
    if sh == "sphere":
        return np.sqrt(lx * lx + ly * ly + lz * lz) - s[0]
    if sh == "ellipsoid":
        k0 = np.sqrt((lx / s[0]) ** 2 + (ly / s[1]) ** 2 + (lz / s[2]) ** 2)
        k1 = np.sqrt((lx / s[0] ** 2) ** 2 + (ly / s[1] ** 2) ** 2 + (lz / s[2] ** 2) ** 2)
        return k0 * (k0 - 1) / np.maximum(k1, 1e-9)
    if sh == "capsule":
        h = max(s[1] / 2 - s[0], 0)
        cz = np.clip(lz, -h, h)
        return np.sqrt(lx * lx + ly * ly + (lz - cz) ** 2) - s[0]
    if sh == "box":
        qx, qy, qz = np.abs(lx) - s[0] / 2, np.abs(ly) - s[1] / 2, np.abs(lz) - s[2] / 2
        out = np.sqrt(np.maximum(qx, 0) ** 2 + np.maximum(qy, 0) ** 2 + np.maximum(qz, 0) ** 2)
        return out + np.minimum(np.maximum(np.maximum(qx, qy), qz), 0)
    q = np.sqrt(lx * lx + ly * ly) - s[0]
    return np.sqrt(q * q + lz * lz) - s[1]


def smin(a, c, k):
    if k <= 1e-9:
        return np.minimum(a, c)
    h = np.maximum(k - np.abs(a - c), 0) / k
    return np.minimum(a, c) - h * h * k * 0.25


def smax(a, c, k):
    return -smin(-a, -c, k)


def surface_nets(d, origin, voxel):
    nx, ny, nz = d.shape
    ins = d < 0
    corners = [(0, 0, 0), (1, 0, 0), (0, 1, 0), (1, 1, 0), (0, 0, 1), (1, 0, 1), (0, 1, 1), (1, 1, 1)]
    sl = [ins[i:nx - 1 + i, j:ny - 1 + j, k:nz - 1 + k] for i, j, k in corners]
    allin = np.logical_and.reduce(sl)
    anyin = np.logical_or.reduce(sl)
    cross = anyin & ~allin
    cells = np.argwhere(cross)
    if len(cells) == 0:
        return None, None
    m = len(cells)
    vals = [d[cells[:, 0] + i, cells[:, 1] + j, cells[:, 2] + k] for i, j, k in corners]
    acc = np.zeros((m, 3))
    cnt = np.zeros(m)
    for a in range(8):
        for c in range(a + 1, 8):
            diff = np.array(corners[a]) != np.array(corners[c])
            if diff.sum() != 1:
                continue
            va, vc = vals[a], vals[c]
            mk = (va < 0) != (vc < 0)
            t = np.where(mk, va / np.where(mk, va - vc, 1), 0)
            pt = np.array(corners[a])[None, :] + t[:, None] * (np.array(corners[c]) - np.array(corners[a]))[None, :]
            acc += np.where(mk[:, None], pt, 0)
            cnt += mk
    verts = (cells + acc / np.maximum(cnt, 1)[:, None]) * voxel + origin
    vid = -np.ones((nx - 1, ny - 1, nz - 1), dtype=np.int64)
    vid[cross] = np.arange(m)
    faces = []
    for a in range(3):
        bx, cx = (a + 1) % 3, (a + 2) % 3
        lo = [slice(None)] * 3
        hi = [slice(None)] * 3
        lo[a] = slice(0, -1)
        hi[a] = slice(1, None)
        s0, s1 = ins[tuple(lo)], ins[tuple(hi)]
        mk = s0 != s1
        inner = [slice(None)] * 3
        inner[bx] = slice(1, d.shape[bx] - 1)
        inner[cx] = slice(1, d.shape[cx] - 1)
        full = np.zeros_like(mk)
        full[tuple(inner)] = True
        idx = np.argwhere(mk & full)
        if len(idx) == 0:
            continue
        flip = s1[tuple(idx.T)]
        quad = []
        for db, dc in ((-1, -1), (0, -1), (0, 0), (-1, 0)):
            ci = idx.copy()
            ci[:, bx] += db
            ci[:, cx] += dc
            quad.append(vid[tuple(ci.T)])
        quad = np.stack(quad, axis=1)
        quad[flip] = quad[flip][:, ::-1]
        faces.append(quad[:, [0, 1, 2]])
        faces.append(quad[:, [0, 2, 3]])
    if not faces:
        return None, None
    return verts, np.concatenate(faces)


DETAIL = {"low": 64, "medium": 96, "high": 140}


def mk_organic(st):
    CUR["used"].add("blobs")
    bls = st.get("blobs")
    if not isinstance(bls, list) or not bls:
        fail("needs 'blobs' (a list of at least one blob)")
    info = [blob_info(bl, i) for i, bl in enumerate(bls)]
    if info[0]["carve"]:
        fail("the first blob cannot carve; carving removes material from the blobs before it")
    if all(i["carve"] for i in info):
        fail("needs at least one blob that is not a carve")
    k = getnum(st, "smooth", 0.0, ge=0)
    detail = getstr(st, "detail", list(DETAIL), "medium")
    lo = np.min([i["at"] - i["ext"] for i in info if not i["carve"]], axis=0)
    hi = np.max([i["at"] + i["ext"] for i in info if not i["carve"]], axis=0)
    N = DETAIL[detail]
    voxel = float(max(hi - lo)) / N
    margin = 2 * voxel + k
    lo, hi = lo - margin, hi + margin
    dims = np.ceil((hi - lo) / voxel).astype(int) + 1
    while int(np.prod(dims)) > 3_600_000:
        voxel *= 1.08
        dims = np.ceil((hi - lo) / voxel).astype(int) + 1
    xs = (lo[0] + np.arange(dims[0]) * voxel).astype(np.float32)[:, None, None]
    ys = (lo[1] + np.arange(dims[1]) * voxel).astype(np.float32)[None, :, None]
    zs = (lo[2] + np.arange(dims[2]) * voxel).astype(np.float32)[None, None, :]
    d = None
    for bl in info:
        bd = blob_distance(bl, xs, ys, zs).astype(np.float32)
        if d is None:
            d = bd
        elif bl["carve"]:
            d = smax(d, -bd, k)
        else:
            d = smin(d, bd, k)
        del bd
    d[0, :, :] = d[-1, :, :] = 1
    d[:, 0, :] = d[:, -1, :] = 1
    d[:, :, 0] = d[:, :, -1] = 1
    verts, faces = surface_nets(d, lo, voxel)
    if verts is None:
        fail("the blobs leave nothing solid (a carve may have removed everything)")
    mesh = trimesh.Trimesh(verts, faces, process=False)
    mesh.merge_vertices()
    mesh.remove_unreferenced_vertices()
    try:
        trimesh.smoothing.filter_taubin(mesh, iterations=6)
    except Exception:
        pass
    if mesh.volume < 0:
        mesh.invert()
    if not mesh.is_watertight:
        trimesh.repair.fill_holes(mesh)
        trimesh.repair.fix_normals(mesh)
    parts = mesh.split(only_watertight=False)
    if len(parts) > 1:
        big = max(parts, key=lambda m: len(m.faces))
        small = [m for m in parts if m is not big]
        if all(len(m.faces) < 0.01 * len(big.faces) for m in small) and False:
            mesh = big
    return mesh


# ---------------------------------------------------------------- edges, fillets, booleans

def edge_mid(e):
    p = e.position_at(0.5)
    return np.array([p.X, p.Y, p.Z])


def pick_edges(shape, where, part):
    mn, mx = shape_bbox(shape)
    tol = 1e-3 * float(np.linalg.norm(mx - mn)) + 1e-6
    out = []
    for e in shape.edges():
        emn, emx = shape_bbox(e)
        if where == "all":
            out.append(e)
        elif where == "top":
            if abs(emn[2] - mx[2]) < tol and abs(emx[2] - mx[2]) < tol:
                out.append(e)
        elif where == "bottom":
            if abs(emn[2] - mn[2]) < tol and abs(emx[2] - mn[2]) < tol:
                out.append(e)
        elif where == "vertical":
            if emx[2] - emn[2] > tol and emx[0] - emn[0] < tol and emx[1] - emn[1] < tol:
                out.append(e)
        elif where == "joins":
            mid = edge_mid(e)
            if any(np.linalg.norm(mid - q) < 4 * tol for q in part.joinpts):
                out.append(e)
    return out


def near_edge(shape, mid, tol):
    best, bd = None, 1e9
    for e in shape.edges():
        dd = np.linalg.norm(edge_mid(e) - mid)
        if dd < bd:
            best, bd = e, dd
    return best if bd < tol else None


def edge_try(s, edges, size, mode):
    v0 = vol(s)
    for f in (1.0, 0.7, 0.5, 0.3, 0.15):
        try:
            r = s.fillet(size * f, edges) if mode == "fillet" else s.chamfer(size * f, None, edges)
            if sane(r) and 0.4 * v0 < vol(r) < 1.3 * v0:
                return r, f
        except Exception:
            continue
    mids = [edge_mid(e) for e in edges][:40]
    tol = 1e-2 * float(np.linalg.norm(np.subtract(*shape_bbox(s)[::-1]))) + 1e-3
    cur, ok = s, 0
    for mid in mids:
        e = near_edge(cur, mid, tol)
        if e is None:
            continue
        for f in (0.5, 0.25):
            try:
                r = cur.fillet(size * f, [e]) if mode == "fillet" else cur.chamfer(size * f, None, [e])
                if sane(r) and 0.4 * v0 < vol(r) < 1.3 * v0:
                    cur, ok = r, ok + 1
                    break
            except Exception:
                continue
    if ok:
        return cur, 0.3
    return None, 0


def edge_op(p, size, where, mode, label):
    out, did = [], False
    for s in solids_of(p.shape):
        edges = pick_edges(s, where, p)
        if not edges:
            out.append(s)
            continue
        r, f = edge_try(s, edges, size, mode)
        if r is None:
            warn(f"{label} on '{p.name}' did not work on this shape and was skipped")
            out.append(s)
        else:
            if f < 1:
                warn(f"{label} on '{p.name}' needed a smaller size than asked")
            out.append(r)
            did = True
    if not did and not any(solids_of(p.shape)):
        fail("nothing to do")
    p.shape = out[0] if len(out) == 1 else b.Compound(out)


def dist_to(solid, pt):
    return b.Vertex(pt[0], pt[1], pt[2]).distance_to(solid)


def new_edges(res, inputs):
    mn, mx = shape_bbox(res)
    tol = 2e-3 * float(np.linalg.norm(mx - mn)) + 1e-4
    boxes = [shape_bbox(i) for i in inputs]
    out = []
    for e in res.edges():
        emn, emx = shape_bbox(e)
        near = [i for i, (a, c) in zip(inputs, boxes) if np.all(emn >= a - tol) and np.all(emx <= c + tol)]
        if len(near) < 2:
            continue
        pts = [e.position_at(t) for t in (0.25, 0.5, 0.75)]
        hits = 0
        for i in near:
            if all(dist_to(i, (q.X, q.Y, q.Z)) < tol for q in pts):
                hits += 1
        if hits >= 2:
            out.append(e)
    return out


def combine(ps, into, st, fillet=None):
    shapes = [p.shape for p in ps]
    res = fuse_all(shapes)
    res = norm(res, "joining")
    aliases = []
    for p in ps:
        aliases += [p.name] + p.aliases
    inputs = []
    for p in ps:
        inputs += solids_of(p.shape)
    ne = []
    try:
        ne = new_edges(res, inputs)
    except Exception:
        ne = []
    q = Part(into, "cad", shape=res, kind=ps[0].kind)
    q.aliases = [a for a in aliases if a != into]
    q.joinpts = [edge_mid(e) for e in ne]
    for p in ps:
        PARTS.pop(p.name, None)
    PARTS[into] = q
    if fillet:
        if not ne:
            warn(f"blend found no join edges to round on '{into}'")
            return q
        edge_op(q, fillet, "joins", "fillet", "blend")
    return q


def getinto(st, ps):
    CUR["used"].add("into")
    into = st.get("into", ps[0].name)
    if not isinstance(into, str) or not into:
        fail("'into' must be a part name")
    if into in PARTS and PARTS[into] not in ps:
        fail(f"'into' names '{into}', which is a different existing part")
    return into


def do_join(st):
    ps = getparts(st, "parts", True, 2)
    combine(ps, getinto(st, ps), st)


def do_blend(st):
    ps = getparts(st, "parts", True, 2)
    r = getnum(st, "radius", gt=0)
    combine(ps, getinto(st, ps), st, fillet=r)


def do_cut(st):
    p = getpart(st, "from")
    cs = getparts(st, "with", True, 1)
    if p in cs:
        fail("a part cannot cut itself")
    v0 = vol(p.shape)
    res = p.shape.cut(*[c.shape for c in cs])
    res = norm(clean(res), "cutting")
    if vol(res) > v0 * 0.9999:
        warn(f"cut on '{p.name}' removed nothing; the cutting parts may not overlap it")
    p.shape = res
    for c in cs:
        PARTS.pop(c.name, None)


def do_round(st, mode="fillet"):
    p = getpart(st, "part")
    key = "radius" if mode == "fillet" else "size"
    r = getnum(st, key, gt=0)
    where = getstr(st, "where", ["all", "top", "bottom", "vertical", "joins"], "all")
    mn, mx = bbox_of(p)
    if r > float(min(mx - mn)):
        fail(f"'{key}' is bigger than the whole part")
    edge_op(p, r, where, mode, "round" if mode == "fillet" else "chamfer")


def do_chamfer(st):
    do_round(st, "chamfer")


def do_hollow(st):
    p = getpart(st, "part")
    wall = getnum(st, "wall", gt=0)
    op = []
    CUR["used"].add("open")
    if has(st, "open"):
        o = st["open"]
        if not isinstance(o, list) or not all(isinstance(x, str) and x.lower() in FACES for x in o):
            fail("'open' must be a list of faces (top, bottom, left, right, front, back)")
        op = [x.lower() for x in o]
    mn, mx = bbox_of(p)
    if wall * 2 >= float(min(mx - mn)):
        fail("'wall' is too thick for this part; the walls would meet")
    out = []
    for s in solids_of(p.shape):
        faces = []
        for nme in op:
            faces += pick_faces(s, nme)
        if op and not faces:
            fail("could not find the face named in 'open' on this part")
        r = None
        for kind in (b.Kind.ARC, b.Kind.INTERSECTION):
            try:
                t = s.offset_3d(faces, -wall, kind=kind)
                tmn, tmx = shape_bbox(t)
                smn, smx = shape_bbox(s)
                if sane(t) and vol(t) < vol(s) and np.all(tmx - tmn > (smx - smn) - 1e-3 * max(smx - smn) - 1e-6):
                    r = t
                    break
            except Exception:
                continue
        if r is None:
            fail("hollowing did not work on this shape; try a smaller 'wall' or make the part with simpler curves")
        out.append(r)
    p.shape = out[0] if len(out) == 1 else b.Compound(out)


def face_axes(name):
    ax = FACES[name][0]
    return {2: (0, 1), 0: (1, 2), 1: (0, 2)}[ax]


def local_vec(plane, u, v, w):
    p = plane.from_local_coords((u, v, w))
    return V(p.X, p.Y, p.Z) if hasattr(p, "X") else V(p)


def do_holes(st):
    p = getpart(st, "part")
    name = getface(st)
    dia = getnum(st, "diameter", gt=0)
    CUR["used"].add("depth")
    dep = st.get("depth", "through")
    plane, mn, mx = face_frame(p.shape, name)
    ax = FACES[name][0]
    if dep == "through":
        depth = float(mx[ax] - mn[ax])
    elif isnum(dep) and dep > 0:
        depth = float(dep)
    else:
        fail("'depth' must be a number bigger than 0 or the word through")
    pos = []
    if has(st, "at"):
        a = st["at"]
        if not isinstance(a, list) or not all(isinstance(q, list) and len(q) == 2 and all(isnum(x) for x in q) for q in a):
            fail("'at' must be a list of [u, v] pairs")
        pos = [tuple(q) for q in a]
    elif has(st, "grid"):
        g = st["grid"]
        if not isinstance(g, dict):
            fail("'grid' needs 'count' and 'spacing'")
        cn = g.get("count")
        sp = g.get("spacing")
        if not (isinstance(cn, list) and len(cn) == 2 and all(isinstance(x, int) and x > 0 for x in cn)):
            fail("'grid' needs 'count' as [nu, nv], whole numbers bigger than 0")
        sp = tovec(sp, 2, "grid spacing")
        pos = [((i - (cn[0] - 1) / 2) * sp[0], (j - (cn[1] - 1) / 2) * sp[1]) for i in range(cn[0]) for j in range(cn[1])]
    elif has(st, "around"):
        a = st["around"]
        if not isinstance(a, dict) or not isinstance(a.get("count"), int) or not isnum(a.get("radius")):
            fail("'around' needs 'count' (whole number) and 'radius'")
        pos = [(a["radius"] * math.cos(2 * math.pi * i / a["count"]), a["radius"] * math.sin(2 * math.pi * i / a["count"])) for i in range(a["count"])]
    else:
        fail("needs 'at', 'grid' or 'around' to say where the holes go")
    if len(pos) > 400:
        fail("too many holes (the most is 400)")
    cyl = b.Solid.make_cylinder(dia / 2, depth + 1.0).moved(b.Location((0, 0, -depth)))
    tools = []
    for u, v in pos:
        loc = b.Location(plane) * b.Location((u, v, 0))
        tools.append(cyl.moved(loc))
    res = p.shape.cut(*tools)
    res = norm(clean(res), "drilling")
    if vol(res) > vol(p.shape) * 0.99999:
        warn(f"holes in '{p.name}' removed nothing; check 'at' and 'face'")
    p.shape = res


def copies_into(p, geoms, st, label):
    CUR["used"].add("separate")
    sep = getbool(st, "separate", False)
    if sep:
        for i, g in enumerate(geoms, start=2):
            nm = f"{p.name}_{i}"
            q = Part(nm, p.engine, kind=p.kind)
            q.aliases = [p.name] + p.aliases
            q.set(g)
            PARTS[nm] = q
        return
    if p.engine == "cad":
        res = fuse_all([p.shape] + geoms)
        p.shape = norm(res, label)
    else:
        p.mesh = trimesh.util.concatenate([p.mesh] + geoms)
        warn(f"'{p.name}' is organic, so its copies are placed side by side without being blended")


def do_row(st):
    p = getpart(st, "part", cad=False)
    n = getint(st, "count", ge=2)
    sp = getvec(st, "spacing", 3)
    if n > 200:
        fail("'count' is too large (the most is 200)")
    geoms = [translate_geom(p, [i * s for s in sp]) for i in range(1, n)]
    copies_into(p, geoms, st, "row")


def do_around(st):
    p = getpart(st, "part", cad=False)
    n = getint(st, "count", ge=2)
    axis = getstr(st, "axis", ["x", "y", "z"], "z")
    if n > 200:
        fail("'count' is too large (the most is 200)")
    base = p
    if has(st, "radius"):
        r = getnum(st, "radius", ge=0)
        mn, mx = bbox_of(p)
        c = (mn + mx) / 2
        i0, i1 = {"z": (0, 1), "x": (1, 2), "y": (0, 2)}[axis]
        sh = np.zeros(3)
        sh[i0] = r - c[i0]
        sh[i1] = -c[i1]
        base = Part(p.name, p.engine, kind=p.kind)
        base.set(translate_geom(p, sh))
        p.set(base.geom())
    geoms = [rotate_geom(p, axis, 360.0 * i / n) for i in range(1, n)]
    copies_into(p, geoms, st, "around")


def do_mirror(st):
    p = getpart(st, "part", cad=False)
    plane = getstr(st, "plane", ["yz", "xz", "xy"])
    keep = getbool(st, "keep", True)
    g = mirror_geom(p, plane)
    if keep:
        copies_into(p, [g], st, "mirror")
    else:
        p.set(g)


# ---------------------------------------------------------------- surface detail

def star_solid(R_out, R_in, teeth, h, twist_deg):
    pts = []
    for i in range(teeth * 2):
        a = math.pi * i / teeth
        r = R_out if i % 2 == 0 else R_in
        pts.append((r * math.cos(a), r * math.sin(a), 0.0))
    face = b.Face(b.Wire.make_polygon([V(q) for q in pts], close=True))
    if abs(twist_deg) < 1e-6:
        return b.Solid.extrude(face, b.Vector(0, 0, h))
    return b.Solid.extrude_linear_with_rotation(face, (0, 0, 0), (0, 0, h), twist_deg)


def prism(width, depth, length):
    pts = [(-width / 2, -length / 2, 0.02), (width / 2, -length / 2, 0.02), (0, -length / 2, -depth)]
    f = b.Face(b.Wire.make_polygon([V(q) for q in pts], close=True))
    return b.Solid.extrude(f, b.Vector(0, length, 0))


def do_knurl(st):
    p = getpart(st, "part")
    name = getface(st, "face", "side", extra=("side",))
    pitch = getnum(st, "pitch", gt=0)
    depth = getnum(st, "depth", gt=0)
    style = getstr(st, "style", ["diamond", "straight"], "diamond")
    mn, mx = bbox_of(p)
    if name == "side":
        cyl = [f for f in p.shape.faces() if f.geom_type == b.GeomType.CYLINDER]
        if not cyl:
            fail("this part has no round side to knurl; use a face (top, bottom, ...) for a flat knurl")
        cf = max(cyl, key=lambda f: shape_bbox(f)[1][0] - shape_bbox(f)[0][0])
        fmn, fmx = shape_bbox(cf)
        R = float(fmx[0] - fmn[0]) / 2
        cx, cy = (fmn[0] + fmx[0]) / 2, (fmn[1] + fmx[1]) / 2
        z0 = getnum(st, "from", float(fmn[2]))
        z1 = getnum(st, "to", float(fmx[2]))
        if z1 <= z0 + 1e-6:
            fail("'to' must be bigger than 'from'")
        if depth >= R * 0.5:
            fail("'depth' is too deep for this part")
        teeth = int(max(8, min(36 if style == 'diamond' else 120, round(2 * math.pi * R / pitch))))
        h = z1 - z0
        tw = min(2.0 * 360.0 / teeth, math.degrees(h * math.tan(math.radians(40)) / R))
        tip = R + 0.1 * depth
        if style == "diamond":
            k = star_solid(tip, R - depth, teeth, h, tw).intersect(star_solid(tip, R - depth, teeth, h, -tw))
            k = b.Compound(list(k)) if isinstance(k, list) else k
        else:
            k = star_solid(tip, R - depth, teeth, h, 0)
        k = norm(k, "knurling")
        neg = b.Solid.make_cylinder(R + 1.0, h).cut(k)
        neg = neg.moved(b.Location((cx, cy, z0)))
        res = p.shape.cut(neg)
    else:
        plane, fmn, fmx = face_frame(p.shape, name)
        iu, iv = face_axes(name)
        eu, ev = float(fmx[iu] - fmn[iu]), float(fmx[iv] - fmn[iv])
        nu, nv = int(math.ceil(eu / pitch)) + 1, int(math.ceil(ev / pitch)) + 1
        if nu > 80 or nv > 80:
            fail("'pitch' is too small for this face (too many grooves)")
        w = pitch
        cut_a = prism(w, depth, ev * 1.5 + 2 * pitch)
        tools = []
        for i in range(nu):
            u = (i - (nu - 1) / 2) * pitch
            tools.append(cut_a.moved(b.Location(plane) * b.Location((u, 0, 0))))
        if style == "diamond":
            cut_b = prism(w, depth, eu * 1.5 + 2 * pitch).rotate(b.Axis.Z, 90)
            for j in range(nv):
                v = (j - (nv - 1) / 2) * pitch
                tools.append(cut_b.moved(b.Location(plane) * b.Location((0, v, 0))))
        res = p.shape.cut(*tools)
    res = norm(clean(res), "knurling")
    if vol(res) > vol(p.shape) * 0.99999:
        warn(f"knurl on '{p.name}' removed nothing")
    p.shape = res


def do_ribs(st):
    p = getpart(st, "part")
    n = getint(st, "count", ge=1)
    depth = getnum(st, "depth", gt=0)
    width = getnum(st, "width", gt=0)
    axis = getstr(st, "axis", ["x", "y", "z"], "z")
    CUR["used"].add("face")
    mn, mx = bbox_of(p)
    c = (mn + mx) / 2
    boxes = []
    if not has(st, "face") or st.get("face") == "side":
        R = float(max(mx[0] - mn[0], mx[1] - mn[1])) / 2
        length = float(mx[2] - mn[2]) * 0.8
        if axis != "z":
            fail("ribs around the side run along z; to run along another axis give a 'face'")
        base = b.Solid.make_box(depth + 0.3 * R, width, length).moved(b.Location((R - 0.3 * R, -width / 2, -length / 2)))
        for i in range(n):
            boxes.append(base.rotate(b.Axis.Z, 360.0 * i / n).moved(b.Location((c[0], c[1], c[2]))))
    else:
        name = getface(st)
        plane, fmn, fmx = face_frame(p.shape, name)
        iu, iv = face_axes(name)
        ext = [float(fmx[iu] - fmn[iu]), float(fmx[iv] - fmn[iv])]
        ax_of = {"x": 0, "y": 1, "z": 2}[axis]
        if ax_of == FACES[name][0]:
            fail("ribs on a face must run across it, not out of it; choose another 'axis'")
        run = 0 if ax_of == iu else 1 if ax_of == iv else None
        if run is None:
            fail("'axis' must lie in the plane of the face")
        across = 1 - run
        inward = min(depth, 0.5 * float(min(mx - mn)))
        L = ext[run] * 0.9
        for i in range(n):
            pos = ((i + 0.5) / n - 0.5) * ext[across]
            sz = [0, 0]
            sz[run], sz[across] = L, width
            bx = b.Solid.make_box(sz[0], sz[1], depth + inward).moved(b.Location((-sz[0] / 2, -sz[1] / 2, -inward)))
            off = [0, 0]
            off[across] = pos
            boxes.append(bx.moved(b.Location(plane) * b.Location((off[0], off[1], 0))))
    res = fuse_all([p.shape] + boxes)
    p.shape = norm(res, "ribs")


def text_solid(txt, size, height, font):
    faces = []
    if not os.environ.get("SHAPES_BLOCKFONT"):
        try:
            t = b.Text(txt, font_size=size, font=font or "Arial")
            faces = list(t.faces())
        except Exception:
            faces = []
    sols = []
    if faces:
        for f in faces:
            try:
                sols.append(b.Solid.extrude(f, b.Vector(0, 0, height)))
            except Exception:
                pass
    if not sols:
        warn("no font was available, so the text was drawn with a simple block font")
        u = size / 7.0
        txt = txt.upper()
        width = len(txt) * 6 * u - u
        for ci, ch in enumerate(txt):
            rows = BLOCKFONT.get(ch)
            if not rows:
                continue
            for ri, bits in enumerate(rows):
                x = 0
                while x < 5:
                    if bits >> (4 - x) & 1:
                        x2 = x
                        while x2 + 1 < 5 and bits >> (4 - x2 - 1) & 1:
                            x2 += 1
                        w = (x2 - x + 1) * u
                        ox = ci * 6 * u + x * u - width / 2
                        oy = (6 - ri) * u - size / 2
                        sols.append(b.Solid.make_box(w + 0.12 * u, 1.12 * u, height).moved(b.Location((ox - 0.06 * u, oy - 0.06 * u, 0))))
                        x = x2 + 1
                    else:
                        x += 1
    if not sols:
        return None
    return fuse_all(sols)


BLOCKFONT = {
    "A": (14, 17, 17, 31, 17, 17, 17), "B": (30, 17, 17, 30, 17, 17, 30), "C": (14, 17, 16, 16, 16, 17, 14),
    "D": (30, 17, 17, 17, 17, 17, 30), "E": (31, 16, 16, 30, 16, 16, 31), "F": (31, 16, 16, 30, 16, 16, 16),
    "G": (14, 17, 16, 23, 17, 17, 15), "H": (17, 17, 17, 31, 17, 17, 17), "I": (14, 4, 4, 4, 4, 4, 14),
    "J": (7, 2, 2, 2, 2, 18, 12), "K": (17, 18, 20, 24, 20, 18, 17), "L": (16, 16, 16, 16, 16, 16, 31),
    "M": (17, 27, 21, 21, 17, 17, 17), "N": (17, 17, 25, 21, 19, 17, 17), "O": (14, 17, 17, 17, 17, 17, 14),
    "P": (30, 17, 17, 30, 16, 16, 16), "Q": (14, 17, 17, 17, 21, 18, 13), "R": (30, 17, 17, 30, 20, 18, 17),
    "S": (15, 16, 16, 14, 1, 1, 30), "T": (31, 4, 4, 4, 4, 4, 4), "U": (17, 17, 17, 17, 17, 17, 14),
    "V": (17, 17, 17, 17, 17, 10, 4), "W": (17, 17, 17, 21, 21, 27, 17), "X": (17, 17, 10, 4, 10, 17, 17),
    "Y": (17, 17, 10, 4, 4, 4, 4), "Z": (31, 1, 2, 4, 8, 16, 31), "0": (14, 17, 19, 21, 25, 17, 14),
    "1": (4, 12, 4, 4, 4, 4, 14), "2": (14, 17, 1, 2, 4, 8, 31), "3": (31, 2, 4, 2, 1, 17, 14),
    "4": (2, 6, 10, 18, 31, 2, 2), "5": (31, 16, 30, 1, 1, 17, 14), "6": (6, 8, 16, 30, 17, 17, 14),
    "7": (31, 1, 2, 4, 8, 8, 8), "8": (14, 17, 17, 14, 17, 17, 14), "9": (14, 17, 17, 15, 1, 2, 12),
    "-": (0, 0, 0, 31, 0, 0, 0), ".": (0, 0, 0, 0, 0, 12, 12), "+": (0, 4, 4, 31, 4, 4, 0),
    "/": (1, 1, 2, 4, 8, 16, 16), ":": (0, 12, 12, 0, 12, 12, 0), "!": (4, 4, 4, 4, 4, 0, 4),
}


def do_text(st):
    p = getpart(st, "part")
    name = getface(st)
    txt = getstr(st, "text")
    if not txt.strip() or len(txt) > 60:
        fail("'text' must have between 1 and 60 characters")
    size = getnum(st, "size", gt=0)
    depth = getnum(st, "depth", gt=0)
    raised = getbool(st, "raised", True)
    font = getstr(st, "font", default="Arial")
    plane, mn, mx = face_frame(p.shape, name)
    t = text_solid(txt, size, depth + 0.05, font)
    if t is None:
        fail("the text could not be drawn")
    t = t.moved(b.Location((0, 0, -0.05 if raised else -depth)))
    t = t.moved(b.Location(plane))
    if raised:
        res = fuse_all([p.shape, t])
    else:
        res = clean(p.shape.cut(t))
        if vol(norm(res, "engraving")) > vol(p.shape) * 0.99999:
            warn(f"the engraved text on '{p.name}' removed nothing")
    p.shape = norm(res, "text")


def do_studs(st):
    p = getpart(st, "part")
    name = getface(st)
    CUR["used"].add("grid")
    g = st.get("grid")
    if not isinstance(g, dict):
        fail("needs 'grid' with 'count' and 'spacing'")
    cn, sp = g.get("count"), g.get("spacing")
    if not (isinstance(cn, list) and len(cn) == 2 and all(isinstance(x, int) and x > 0 for x in cn)):
        fail("'grid' needs 'count' as [nu, nv], whole numbers bigger than 0")
    sp = tovec(sp, 2, "grid spacing")
    dia = getnum(st, "diameter", gt=0)
    hh = getnum(st, "height", gt=0)
    if cn[0] * cn[1] > 400:
        fail("too many studs (the most is 400)")
    plane, mn, mx = face_frame(p.shape, name)
    base = b.Solid.make_cylinder(dia / 2, hh + 0.05).moved(b.Location((0, 0, -0.05)))
    tools = []
    for i in range(cn[0]):
        for j in range(cn[1]):
            u, v = (i - (cn[0] - 1) / 2) * sp[0], (j - (cn[1] - 1) / 2) * sp[1]
            tools.append(base.moved(b.Location(plane) * b.Location((u, v, 0))))
    p.shape = norm(fuse_all([p.shape] + tools), "studs")


def do_seam(st):
    p = getpart(st, "part")
    z = getnum(st, "at_z")
    depth = getnum(st, "depth", gt=0)
    width = getnum(st, "width", gt=0)
    mn, mx = bbox_of(p)
    if not mn[2] < z < mx[2]:
        fail("'at_z' is outside the part")
    slab = b.Solid.make_box(mx[0] - mn[0] + 4, mx[1] - mn[1] + 4, width).moved(b.Location((mn[0] - 2, mn[1] - 2, z - width / 2)))
    sec = b.Compound(list(p.shape.intersect(slab)))
    if not sec.solids():
        fail("nothing of the part is at 'at_z'")
    smn, smx = shape_bbox(sec)
    cx, cy = (smn[0] + smx[0]) / 2, (smn[1] + smx[1]) / 2
    R = float(max(smx[0] - smn[0], smx[1] - smn[1])) / 2
    if depth >= R:
        fail("'depth' is deeper than the part is wide there")
    ring = b.Solid.make_cylinder(R + 1.0, width).cut(b.Solid.make_cylinder(R - depth, width + 2).moved(b.Location((0, 0, -1))))
    ring = ring.moved(b.Location((cx, cy, z - width / 2)))
    res = norm(clean(p.shape.cut(ring)), "seam")
    p.shape = res


# ---------------------------------------------------------------- materials and textures

PRESETS = {
    "steel": dict(color="#b9bdc3", rough=0.35, metal=1.0),
    "brushed steel": dict(color="#b4b8bd", rough=0.42, metal=1.0, texture="brushed"),
    "aluminium": dict(color="#cfd2d6", rough=0.4, metal=1.0),
    "brass": dict(color="#c9a34a", rough=0.3, metal=1.0),
    "copper": dict(color="#b9704a", rough=0.32, metal=1.0),
    "gold": dict(color="#e3b53c", rough=0.22, metal=1.0),
    "chrome": dict(color="#e4e7ea", rough=0.05, metal=1.0),
    "black plastic": dict(color="#1c1c1f", rough=0.45, metal=0.0),
    "white plastic": dict(color="#ececea", rough=0.45, metal=0.0),
    "colored plastic": dict(color="#d4482f", rough=0.4, metal=0.0),
    "rubber": dict(color="#232323", rough=0.92, metal=0.0),
    "oak": dict(color="#b98d56", rough=0.6, metal=0.0, texture="woodgrain"),
    "walnut": dict(color="#6c4a33", rough=0.55, metal=0.0, texture="woodgrain"),
    "pine": dict(color="#dcb980", rough=0.65, metal=0.0, texture="woodgrain"),
    "bamboo": dict(color="#cfb36b", rough=0.55, metal=0.0, texture="woodgrain"),
    "ceramic": dict(color="#efeee8", rough=0.25, metal=0.0),
    "porcelain": dict(color="#f7f7f4", rough=0.12, metal=0.0),
    "glass": dict(color="#cfe6ee", rough=0.05, metal=0.0, alpha=0.35),
    "concrete": dict(color="#9b9b97", rough=0.92, metal=0.0, texture="stone"),
    "stone": dict(color="#8c8c86", rough=0.85, metal=0.0, texture="stone"),
    "marble": dict(color="#ecebe8", rough=0.2, metal=0.0, texture="marble"),
    "fabric": dict(color="#6b7fa8", rough=0.95, metal=0.0, texture="fabric"),
    "leather": dict(color="#5c3b2a", rough=0.6, metal=0.0, texture="leather"),
    "paper": dict(color="#f1eee4", rough=0.9, metal=0.0),
    "cardboard": dict(color="#b18b5b", rough=0.9, metal=0.0, texture="speckle"),
    "wax": dict(color="#e8dcb4", rough=0.5, metal=0.0),
}
ALIASES = {"aluminum": "aluminium", "plastic": "colored plastic", "coloured plastic": "colored plastic", "wood": "oak",
           "brushed metal": "brushed steel", "metal": "steel", "iron": "steel", "cloth": "fabric", "glaze": "ceramic"}
TEXTURES = ["woodgrain", "brushed", "fabric", "leather", "stone", "marble", "speckle", "knit", "none"]
TILE_MM = {"woodgrain": 120, "brushed": 60, "fabric": 25, "leather": 30, "stone": 150, "marble": 300, "speckle": 80, "knit": 30}
DEFAULT_MAT = dict(color="#bfc3c9", rough=0.5, metal=0.0)


def hex_rgb(s):
    if not isinstance(s, str) or not re.fullmatch(r"#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})", s.strip()):
        return None
    s = s.strip()[1:]
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    return [int(s[i:i + 2], 16) / 255 for i in (0, 2, 4)]


def read_material(name, spec):
    def mfail(msg):
        raise SpecError(f"materials '{name}': {msg}")
    if not isinstance(spec, dict):
        mfail("must be an object like preset, color, texture, roughness, metal")
    m = dict(DEFAULT_MAT)
    m["texture"] = "none"
    m["alpha"] = 1.0
    m["scale"] = 1.0
    if "preset" in spec:
        pr = spec["preset"]
        if not isinstance(pr, str):
            mfail("'preset' must be text")
        key = re.sub(r"[\s_\-]+", " ", pr.strip().lower())
        key = ALIASES.get(key, key)
        if key in PRESETS:
            m.update({k: v for k, v in PRESETS[key].items()})
        else:
            warn(f"material '{name}': unknown preset; known presets are " + ", ".join(PRESETS))
    if "color" in spec:
        rgb = hex_rgb(spec["color"])
        if rgb is None:
            mfail("'color' must look like #rrggbb")
        m["color"] = spec["color"]
    if "texture" in spec:
        t = str(spec["texture"]).lower()
        if t not in TEXTURES:
            mfail("'texture' must be one of " + ", ".join(TEXTURES))
        m["texture"] = t
    for key, tgt in (("roughness", "rough"), ("metal", "metal"), ("alpha", "alpha")):
        if key in spec:
            v = spec[key]
            if not isnum(v) or not 0 <= v <= 1:
                mfail(f"'{key}' must be a number from 0 to 1")
            m[tgt] = float(v)
    if "scale" in spec:
        if not isnum(spec["scale"]) or spec["scale"] <= 0:
            mfail("'scale' must be a number bigger than 0")
        m["scale"] = float(spec["scale"])
    return m


def noise(N, seed, beta=2.0, ax=1.0, ay=1.0):
    rng = np.random.default_rng(seed)
    f = np.fft.fftfreq(N)
    fx, fy = np.meshgrid(f, f)
    r = np.sqrt((fx * ax) ** 2 + (fy * ay) ** 2)
    r[0, 0] = 1
    amp = 1 / r ** (beta / 2)
    amp[0, 0] = 0
    n = np.fft.ifft2(amp * np.exp(2j * np.pi * rng.random((N, N)))).real
    return (n - n.mean()) / (n.std() + 1e-9)


def cellular(N, cells, seed):
    rng = np.random.default_rng(seed)
    pts = (np.stack(np.meshgrid(np.arange(cells), np.arange(cells), indexing="ij"), -1) + rng.random((cells, cells, 2))) / cells
    yy, xx = np.meshgrid(np.arange(N) / N, np.arange(N) / N, indexing="ij")
    best1 = np.full((N, N), 9.0)
    best2 = np.full((N, N), 9.0)
    ci = (np.floor(yy * cells).astype(int), np.floor(xx * cells).astype(int))
    for di in (-1, 0, 1):
        for dj in (-1, 0, 1):
            ii, jj = (ci[0] + di) % cells, (ci[1] + dj) % cells
            py = pts[ii, jj, 0] + np.floor(yy * cells + di - ci[0] * 0 - (yy * cells - ci[0])).astype(int) * 0
            py = (ci[0] + di + pts[ii, jj, 0] * cells) / cells
            px = (ci[1] + dj + pts[ii, jj, 1] * cells) / cells
            d = np.sqrt((yy - py) ** 2 + (xx - px) ** 2)
            new1 = np.minimum(best1, d)
            best2 = np.minimum(best2, np.maximum(best1, d))
            best1 = new1
    return best1 * cells, best2 * cells


def make_texture(kind, seed=7, N=512):
    y, x = np.meshgrid(np.arange(N) / N, np.arange(N) / N, indexing="ij")
    tau = 2 * np.pi
    n1 = noise(N, seed, 2.5)
    if kind == "woodgrain":
        warp = noise(N, seed + 1, 3.0, 4, 1) * 0.04
        rings = 0.5 + 0.5 * np.sin(tau * (7 * (y + warp) + 2 * x * 0))
        streak = noise(N, seed + 2, 1.2, 12, 1)
        h = 0.5 * rings + 0.25 * streak
        shade = 0.78 + 0.2 * rings + 0.05 * streak
    elif kind == "brushed":
        st = noise(N, seed, 1.0, 40, 1)
        h = 0.35 * st
        shade = 1 + 0.06 * st
    elif kind == "fabric":
        w = np.sin(tau * 24 * x) * np.sin(tau * 24 * y)
        th = noise(N, seed, 0.8)
        h = 0.5 + 0.3 * w + 0.08 * th
        shade = 0.82 + 0.16 * (0.5 + 0.5 * w) + 0.04 * th
    elif kind == "leather":
        f1, f2 = cellular(N, 28, seed)
        c = np.clip((f2 - f1) * 3.2, 0, 1)
        h = c + 0.1 * n1
        shade = 0.72 + 0.24 * c + 0.03 * n1
    elif kind == "stone":
        sp = noise(N, seed + 3, 0.2)
        f1, f2 = cellular(N, 7, seed)
        c = np.clip((f2 - f1) * 5, 0, 1)
        h = 0.5 * n1 + 0.2 * sp - 0.3 * (1 - c)
        shade = 1 + 0.11 * n1 + 0.05 * sp - 0.1 * (1 - c)
    elif kind == "marble":
        tur = noise(N, seed, 3.0)
        v = np.abs(np.sin(tau * (2 * x + 1 * y + 0.35 * tur)))
        vein = (1 - v) ** 10
        h = 0.05 * n1
        shade = 1 - 0.5 * vein + 0.03 * n1
    elif kind == "speckle":
        sp = noise(N, seed, 0.3)
        fl = np.clip((sp - 1.4) * 1.2, 0, 1)
        fl2 = np.clip((-sp - 1.5) * 1.2, 0, 1)
        h = 0.2 * n1 - 0.4 * fl
        shade = 1 - 0.35 * fl + 0.15 * fl2 + 0.03 * n1
    else:
        cx, ry = 16, 20
        u = (x * cx) % 1
        v = (y * ry) % 1
        tri = lambda t: 1 - np.abs(2 * (t % 1) - 1)
        left = tri(u + 0.5 * v - 0.25)
        right = tri(u - 0.5 * v + 0.25)
        h = np.maximum(left, right) * (0.7 + 0.3 * np.sin(np.pi * v))
        shade = 0.7 + 0.3 * h + 0.03 * n1
    return np.clip(shade, 0.2, 1.4), h


def normal_map(h, strength=3.0):
    gx = (np.roll(h, -1, 1) - np.roll(h, 1, 1)) * 0.5 * strength
    gy = (np.roll(h, -1, 0) - np.roll(h, 1, 0)) * 0.5 * strength
    n = np.stack([-gx, gy, np.ones_like(h)], -1)
    n /= np.linalg.norm(n, axis=-1, keepdims=True)
    return Image.fromarray(((n * 0.5 + 0.5) * 255).astype(np.uint8))


TEX_CACHE = {}


def texture_images(kind, color, seed):
    key = (kind, color)
    if key in TEX_CACHE:
        return TEX_CACHE[key]
    shade, h = make_texture(kind, seed)
    rgb = np.array(hex_rgb(color))
    img = np.clip(rgb[None, None, :] * shade[:, :, None], 0, 1)
    out = (Image.fromarray((img * 255).astype(np.uint8)), normal_map(h))
    TEX_CACHE[key] = out
    return out


# ---------------------------------------------------------------- meshes, uv, glb

def cad_mesh(shape):
    mn, mx = shape_bbox(shape)
    diag = float(np.linalg.norm(mx - mn))
    verts, tris = shape.tessellate(max(diag * 0.0006, 0.01), 0.12)
    v = np.array([[q.X, q.Y, q.Z] for q in verts])
    m = trimesh.Trimesh(v, np.array(tris), process=False)
    m.merge_vertices()
    m.update_faces(m.nondegenerate_faces())
    m.remove_unreferenced_vertices()
    if not m.is_watertight:
        trimesh.repair.fill_holes(m)
    trimesh.repair.fix_normals(m)
    return m


def smooth_normals(mesh, angle_deg):
    sm = trimesh.graph.smooth_shade(mesh, angle=math.radians(angle_deg))
    return np.asarray(sm.vertices), np.asarray(sm.faces), np.asarray(sm.vertex_normals)


def build_visual(p, mesh, mat):
    if p.engine == "cad":
        verts, faces, normals = smooth_normals(mesh, 32)
    else:
        verts, faces, normals = np.asarray(mesh.vertices), np.asarray(mesh.faces), np.asarray(mesh.vertex_normals)
    tex = mat["texture"]
    rgb = hex_rgb(mat["color"])
    alpha = mat["alpha"]
    if tex == "none":
        pb = trimesh.visual.material.PBRMaterial(baseColorFactor=[int(c * 255) for c in rgb] + [int(alpha * 255)],
                                                 roughnessFactor=mat["rough"], metallicFactor=mat["metal"],
                                                 alphaMode="BLEND" if alpha < 1 else "OPAQUE", doubleSided=alpha < 1)
        out = trimesh.Trimesh(verts, faces, vertex_normals=normals, process=False)
        out.visual = trimesh.visual.TextureVisuals(uv=np.zeros((len(verts), 2)), material=pb)
        return out
    tile = TILE_MM[tex] * mat["scale"]
    mn, mx = mesh.bounds
    c = (mn + mx) / 2
    if p.kind == "round":
        ang = (np.arctan2(verts[:, 1] - c[1], verts[:, 0] - c[0]) / (2 * math.pi)) % 1.0
        fv = faces
        bad = (ang[fv].max(1) - ang[fv].min(1)) > 0.5
        sel = bad[:, None] & (ang[fv] < 0.5)
        fv = fv.copy()
        verts_l, ang_l, norm_l = verts, ang, normals
        if sel.any():
            idx = np.unique(fv[sel])
            newv = len(verts) + np.arange(len(idx))
            mp = np.searchsorted(idx, fv[sel])
            fv[sel] = newv[mp]
            verts_l = np.vstack([verts, verts[idx]])
            norm_l = np.vstack([normals, normals[idx]])
            ang_l = np.concatenate([ang, ang[idx] + 1.0])
        rad = float(np.mean(np.hypot(verts[:, 0] - c[0], verts[:, 1] - c[1])))
        reps = max(1, round(2 * math.pi * rad / tile))
        uv = np.stack([(verts_l[:, 2] - mn[2]) / tile, ang_l * reps], 1)
        faces, verts, normals = fv, verts_l, norm_l
        out = trimesh.Trimesh(verts, faces, vertex_normals=normals, process=False)
    else:
        tri = verts[faces]
        fn = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
        a = np.argmax(np.abs(fn), axis=1)
        L = int(np.argmax(mx - mn))
        u_ax = np.zeros(len(faces), dtype=int)
        v_ax = np.zeros(len(faces), dtype=int)
        for ax in range(3):
            m = a == ax
            p1, q1 = [i for i in range(3) if i != ax]
            if ax == L:
                u_ax[m], v_ax[m] = p1, q1
            elif L == p1:
                u_ax[m], v_ax[m] = p1, q1
            else:
                u_ax[m], v_ax[m] = q1, p1
        uu = np.take_along_axis(tri, u_ax[:, None, None].repeat(3, 1), 2)[:, :, 0]
        vv = np.take_along_axis(tri, v_ax[:, None, None].repeat(3, 1), 2)[:, :, 0]
        uv = np.stack([uu.reshape(-1), vv.reshape(-1)], 1) / tile
        verts = tri.reshape(-1, 3)
        normals = normals[faces].reshape(-1, 3)
        faces = np.arange(len(verts)).reshape(-1, 3)
        out = trimesh.Trimesh(verts, faces, vertex_normals=normals, process=False)
    base, nmap = texture_images(tex, mat["color"], 11 + sum(map(ord, tex)))
    pb = trimesh.visual.material.PBRMaterial(baseColorTexture=base, normalTexture=nmap, roughnessFactor=mat["rough"],
                                             metallicFactor=mat["metal"], alphaMode="BLEND" if alpha < 1 else "OPAQUE",
                                             baseColorFactor=[255, 255, 255, int(alpha * 255)], doubleSided=alpha < 1)
    out.visual = trimesh.visual.TextureVisuals(uv=uv, material=pb)
    return out


def material_for(p, mats):
    for nm in [p.name] + p.aliases:
        if nm in mats:
            USED_MATS.add(nm)
            return mats[nm]
    if "*" in mats:
        return mats["*"]
    return dict(DEFAULT_MAT, texture="none", alpha=1.0, scale=1.0)


USED_MATS = set()


def views_text(mesh):
    pts, _ = trimesh.sample.sample_surface(mesh, 90000, seed=1)
    mn, mx = mesh.bounds
    specs = [("FRONT (from -y: x across, z up)", 0, 2, 1, False), ("SIDE (from +x: y across, z up)", 1, 2, 0, True),
             ("TOP (from +z: x across, y up)", 0, 1, 2, True)]
    out = []
    for title, iu, iv, idp, flipdepth in specs:
        eu, ev = max(float(mx[iu] - mn[iu]), 1e-6), max(float(mx[iv] - mn[iv]), 1e-6)
        cw = max(eu / 48, ev / (2 * 28))
        cols, rows = int(math.ceil(eu / cw)) + 0, int(math.ceil(ev / (2 * cw)))
        cols, rows = max(cols, 1), max(rows, 1)
        ci = np.minimum(((pts[:, iu] - mn[iu]) / cw).astype(int), cols - 1)
        ri = np.minimum(((pts[:, iv] - mn[iv]) / (2 * cw)).astype(int), rows - 1)
        depth = pts[:, idp] - mn[idp]
        if not flipdepth and idp == 1:
            near = depth
        elif idp == 1:
            near = depth
        else:
            near = (mx[idp] - mn[idp]) - depth if idp == 2 else (mx[idp] - mn[idp]) - depth
        if title.startswith("FRONT"):
            near = pts[:, 1] - mn[1]
        elif title.startswith("SIDE"):
            near = mx[0] - pts[:, 0]
        else:
            near = mx[2] - pts[:, 2]
        grid = np.full((rows, cols), np.inf)
        np.minimum.at(grid, (ri, ci), near)
        span = max(float(mx[idp] - mn[idp]), 1e-6)
        lines = []
        for r in range(rows - 1, -1, -1):
            row = ""
            for cc in range(cols):
                v = grid[r, cc]
                if not np.isfinite(v):
                    row += " "
                else:
                    f = v / span
                    row += "#" if f < 0.34 else "+" if f < 0.67 else "."
            lines.append(row.rstrip())
        out.append(f"{title}: {eu:.0f} x {ev:.0f} mm\n" + "\n".join(lines))
    return "\n\n".join(out)


# ---------------------------------------------------------------- driver

OPS = {"hollow": do_hollow, "blend": do_blend, "join": do_join, "cut": do_cut, "round": do_round, "chamfer": do_chamfer,
       "holes": do_holes, "row": do_row, "around": do_around, "mirror": do_mirror, "knurl": do_knurl, "ribs": do_ribs,
       "text": do_text, "studs": do_studs, "seam": do_seam}
SHAPE_NAMES = list(MAKERS) + ["organic"]


def run_make(st):
    nm = st["make"]
    if not isinstance(nm, str) or not re.fullmatch(r"[A-Za-z0-9_\- ]{1,40}", nm):
        fail("the part name must be 1 to 40 letters, digits, spaces, - or _")
    if nm in PARTS:
        fail(f"a part named '{nm}' already exists")
    shp = getstr(st, "shape", SHAPE_NAMES)
    if shp == "organic":
        mesh = mk_organic(st)
        p = Part(nm, "organic", mesh=mesh, kind="box")
    else:
        shape, kind = MAKERS[shp](st)
        if shp in CENTRE_XY or shp in ():
            pass
        p = Part(nm, "cad", shape=shape, kind=kind)
    place(p, st)
    PARTS[nm] = p


def run_step(i, st):
    CUR["n"] = i
    CUR["used"] = set()
    if os.environ.get("SHAPES_DEBUG"):
        print(f"[{time.time() - T0:.1f}s] step {i}", file=sys.stderr, flush=True)
    if not isinstance(st, dict):
        CUR["label"] = "?"
        fail("each step must be an object with 'make' or 'do'")
    if "make" in st:
        CUR["label"] = str(st["make"])
        run_make(st)
    elif "do" in st:
        op = st["do"]
        if not isinstance(op, str) or op.lower() not in OPS:
            CUR["label"] = str(op)
            fail("'do' must be one of " + ", ".join(OPS))
        op = op.lower()
        CUR["label"] = f"{op} {st.get('part') or st.get('from') or ''}".strip()
        OPS[op](st)
    else:
        CUR["label"] = "?"
        fail("needs 'make' (a new part) or 'do' (an operation)")
    ignored = [k for k in st if k not in CUR["used"] and k not in ("make", "do", "shape", "at", "turn", "on", "comment", "note")]
    for k in ignored:
        warn(f"step {i} ({CUR['label']}): the field '{k}' is not used here and was ignored")


def check_organic_mix(spec):
    pass


def main(path):
    t0 = time.time()
    try:
        with open(path, "r", encoding="utf-8") as fh:
            spec = json.load(fh)
    except FileNotFoundError:
        return err("the spec file was not found")
    except json.JSONDecodeError as e:
        return err(f"the spec is not valid JSON (line {e.lineno}, column {e.colno}: {e.msg})")
    if not isinstance(spec, dict):
        return err("the spec must be a JSON object with 'name', 'steps' and optionally 'materials'")
    name = spec.get("name", "model")
    if not isinstance(name, str) or not name.strip():
        return err("'name' must be text")
    name = re.sub(r"[^A-Za-z0-9_\-]+", "_", name.strip())[:60] or "model"
    steps = spec.get("steps")
    if not isinstance(steps, list) or not steps:
        return err("'steps' must be a list with at least one step")
    if len(steps) > 300:
        return err("'steps' is too long (the most is 300)")
    mats_in = spec.get("materials", {})
    if not isinstance(mats_in, dict):
        return err("'materials' must be an object with one entry per part name")
    try:
        mats = {k: read_material(k, v) for k, v in mats_in.items()}
        for i, st in enumerate(steps, start=1):
            run_step(i, st)
        CUR["n"] = 0
        if not PARTS:
            return err("the spec made no parts")
        for k in mats:
            if k != "*" and k not in PARTS and not any(k in p.aliases for p in PARTS.values()):
                warn(f"materials has '{k}' but no part has that name")
        return finish(name, mats, t0)
    except SpecError as e:
        return err(str(e))
    except Exception as e:
        if os.environ.get("SHAPES_DEBUG"):
            traceback.print_exc()
        where = f"step {CUR['n']} ({CUR['label']}): " if CUR["n"] else ""
        return err(f"{where}this step failed inside the CAD kernel ({type(e).__name__}); try simpler or smaller numbers")


def err(msg):
    REAL_STDOUT.write("SHAPES " + json.dumps({"error": msg}) + "\n")
    REAL_STDOUT.flush()
    return 1


def finish(name, mats, t0):
    os.makedirs("output", exist_ok=True)
    meshes, glb_parts, info = {}, {}, []
    bodies, cad_shapes, volume = 0, [], 0.0
    for nm, p in PARTS.items():
        if p.engine == "cad":
            m = cad_mesh(p.shape)
            cad_shapes.append(p.shape)
            bodies += len(solids_of(p.shape))
            volume += vol(p.shape)
        else:
            m = p.mesh
            bodies += len(m.split(only_watertight=False))
            volume += abs(m.volume)
        meshes[nm] = m
        mn, mx = m.bounds
        info.append({"name": nm, "engine": p.engine, "size": [round(float(x), 2) for x in (mx - mn)]})
    allm = trimesh.util.concatenate(list(meshes.values()))
    watertight = all(m.is_watertight for m in meshes.values())
    if not watertight:
        bad = [nm for nm, m in meshes.items() if not m.is_watertight]
        warn("not watertight: " + ", ".join(bad))
    amn, amx = allm.bounds
    allm.export(os.path.join("output", name + ".stl"))
    if cad_shapes:
        comp = b.Compound(children=[s for s in cad_shapes]) if len(cad_shapes) > 1 else cad_shapes[0]
        for nm, p in PARTS.items():
            if p.engine == "cad":
                try:
                    p.shape.label = nm
                except Exception:
                    pass
        b.export_step(comp, os.path.join("output", name + ".step"))
    scene = trimesh.Scene()
    yup = trimesh.transformations.rotation_matrix(-math.pi / 2, [1, 0, 0])
    for nm, p in PARTS.items():
        vis = build_visual(p, meshes[nm], material_for(p, mats))
        vis.apply_transform(yup)
        scene.add_geometry(vis, node_name=nm, geom_name=nm)
    scene.export(os.path.join("output", name + ".glb"))
    try:
        views = views_text(allm)
    except Exception:
        views = ""
    res = {"name": name, "size": [round(float(x), 2) for x in (amx - amn)], "bodies": bodies, "watertight": bool(watertight),
           "volume": round(float(volume), 1), "parts": info, "views": views, "warnings": WARN, "seconds": round(time.time() - t0, 1)}
    REAL_STDOUT.write("SHAPES " + json.dumps(res) + "\n")
    REAL_STDOUT.flush()
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(err("run it as: python mollama_shapes.py spec.json"))
    try:
        code = main(sys.argv[1])
    except SpecError as e:
        code = err(str(e))
    except Exception as e:
        if os.environ.get("SHAPES_DEBUG"):
            traceback.print_exc()
        code = err(f"something went wrong while making the files ({type(e).__name__}); try a simpler spec")
    sys.exit(code)
