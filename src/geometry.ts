// Path geometry: every shape becomes subpaths of absolute lines and cubics, so transforms are
// exact, bounds are tight and anchors are countable. Environment-neutral.

import type { Vec2 } from "./base.ts";

export type Seg = { t: "L"; p: Vec2 } | { t: "C"; c1: Vec2; c2: Vec2; p: Vec2 };
export interface Subpath { start: Vec2; segs: Seg[]; closed: boolean }
export type Geometry = Subpath[];
/** Affine [a, b, c, d, e, f]: x' = a x + c y + e, y' = b x + d y + f (SVG's matrix order). */
export type Matrix = [number, number, number, number, number, number];
export interface Box { x: number; y: number; w: number; h: number }

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

export const mul = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
export const translate = (x: number, y: number): Matrix => [1, 0, 0, 1, x, y];
export const scaleM = (sx: number, sy: number): Matrix => [sx, 0, 0, sy, 0, 0];
export const rotateM = (deg: number): Matrix => {
  const r = (deg * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
  return [c, s, -s, c, 0, 0];
};
/** About a point: translate(p) · m · translate(-p). */
export const about = (m: Matrix, p: Vec2): Matrix => mul(translate(p[0], p[1]), mul(m, translate(-p[0], -p[1])));
export const apply = (m: Matrix, p: Vec2): Vec2 => [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];
export const isIdentity = (m: Matrix) => m.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-12);

export function transform(g: Geometry, m: Matrix): Geometry {
  if (isIdentity(m)) return g;
  return g.map((s) => ({
    start: apply(m, s.start),
    closed: s.closed,
    segs: s.segs.map((x) => (x.t === "L" ? { t: "L", p: apply(m, x.p) } : { t: "C", c1: apply(m, x.c1), c2: apply(m, x.c2), p: apply(m, x.p) })),
  }));
}

// ---------- bounds ----------

function cubicExtrema(p0: number, p1: number, p2: number, p3: number): number[] {
  // derivative: 3[(p1-p0)(1-t)^2 + 2(p2-p1)t(1-t) + (p3-p2)t^2]
  const a = -p0 + 3 * p1 - 3 * p2 + p3, b = 2 * (p0 - 2 * p1 + p2), c = p1 - p0;
  const ts: number[] = [];
  if (Math.abs(a) < 1e-12) {
    if (Math.abs(b) > 1e-12) ts.push(-c / b);
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const q = Math.sqrt(disc);
      ts.push((-b + q) / (2 * a), (-b - q) / (2 * a));
    }
  }
  return ts.filter((t) => t > 0 && t < 1);
}
const cubicAt = (p0: number, p1: number, p2: number, p3: number, t: number) => {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
};

export function bounds(g: Geometry): Box | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x: number, y: number) => {
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  };
  for (const s of g) {
    let prev = s.start;
    add(prev[0], prev[1]);
    for (const x of s.segs) {
      add(x.p[0], x.p[1]);
      if (x.t === "C") {
        for (const t of cubicExtrema(prev[0], x.c1[0], x.c2[0], x.p[0])) add(cubicAt(prev[0], x.c1[0], x.c2[0], x.p[0], t), cubicAt(prev[1], x.c1[1], x.c2[1], x.p[1], t));
        for (const t of cubicExtrema(prev[1], x.c1[1], x.c2[1], x.p[1])) add(cubicAt(prev[0], x.c1[0], x.c2[0], x.p[0], t), cubicAt(prev[1], x.c1[1], x.c2[1], x.p[1], t));
      }
      prev = x.p;
    }
  }
  return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export function unionBox(boxes: (Box | null)[]): Box | null {
  const bs = boxes.filter((b): b is Box => !!b);
  if (!bs.length) return null;
  const x0 = Math.min(...bs.map((b) => b.x)), y0 = Math.min(...bs.map((b) => b.y));
  const x1 = Math.max(...bs.map((b) => b.x + b.w)), y1 = Math.max(...bs.map((b) => b.y + b.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export const center = (b: Box): Vec2 => [b.x + b.w / 2, b.y + b.h / 2];

/** Signed area of the flattened outline (positive is clockwise in y-down space). */
export function area(g: Geometry): number {
  let a = 0;
  for (const s of g) {
    const pts = flatten(s, 16);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], q = pts[(i + 1) % pts.length];
      a += p[0] * q[1] - q[0] * p[1];
    }
  }
  return a / 2;
}

function flatten(s: Subpath, n: number): Vec2[] {
  const out: Vec2[] = [s.start];
  let prev = s.start;
  for (const x of s.segs) {
    if (x.t === "C") for (let i = 1; i < n; i++) {
      const t = i / n;
      out.push([cubicAt(prev[0], x.c1[0], x.c2[0], x.p[0], t), cubicAt(prev[1], x.c1[1], x.c2[1], x.p[1], t)]);
    }
    out.push(x.p);
    prev = x.p;
  }
  return out;
}

// ---------- anchors ----------

export interface Anchor { at: Vec2; in?: Vec2; out?: Vec2; subpath: number }

/** Every on-curve point, numbered from 1 across subpaths. A closed subpath's closing point isn't repeated. */
export function anchors(g: Geometry): Anchor[] {
  const out: Anchor[] = [];
  g.forEach((s, si) => {
    const first = out.length;
    out.push({ at: s.start, subpath: si + 1 });
    s.segs.forEach((x, i) => {
      if (x.t === "C") out[out.length - 1].out = x.c1;
      const last = i === s.segs.length - 1;
      const closesOnStart = last && s.closed && near(x.p, s.start);
      if (closesOnStart) {
        if (x.t === "C") out[first].in = x.c2;
        return;
      }
      out.push({ at: x.p, subpath: si + 1, ...(x.t === "C" ? { in: x.c2 } : {}) });
    });
  });
  return out;
}

const near = (a: Vec2, b: Vec2) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;

// ---------- output ----------

const fmt = (v: number) => {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? "0" : String(r);
};
const pt = (p: Vec2) => `${fmt(p[0])} ${fmt(p[1])}`;

export function toD(g: Geometry): string {
  return g
    .map((s) => `M${pt(s.start)}${s.segs.map((x) => (x.t === "L" ? `L${pt(x.p)}` : `C${pt(x.c1)} ${pt(x.c2)} ${pt(x.p)}`)).join("")}${s.closed ? "Z" : ""}`)
    .join("");
}

// ---------- shapes ----------

const K = 0.5522847498307936; // 4/3 (√2 − 1): cubic quarter circle

export function ellipse(c: Vec2, rx: number, ry: number): Geometry {
  const [x, y] = c, kx = rx * K, ky = ry * K;
  return [{
    start: [x, y - ry],
    closed: true,
    segs: [
      { t: "C", c1: [x + kx, y - ry], c2: [x + rx, y - ky], p: [x + rx, y] },
      { t: "C", c1: [x + rx, y + ky], c2: [x + kx, y + ry], p: [x, y + ry] },
      { t: "C", c1: [x - kx, y + ry], c2: [x - rx, y + ky], p: [x - rx, y] },
      { t: "C", c1: [x - rx, y - ky], c2: [x - kx, y - ry], p: [x, y - ry] },
    ],
  }];
}

export function rect(at: Vec2, size: Vec2, radius = 0): Geometry {
  const [x, y] = at, [w, h] = size;
  const r = Math.min(radius, w / 2, h / 2);
  if (r <= 0) return polygon([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]);
  const k = r * K;
  return [{
    start: [x + r, y],
    closed: true,
    segs: [
      { t: "L", p: [x + w - r, y] },
      { t: "C", c1: [x + w - r + k, y], c2: [x + w, y + r - k], p: [x + w, y + r] },
      { t: "L", p: [x + w, y + h - r] },
      { t: "C", c1: [x + w, y + h - r + k], c2: [x + w - r + k, y + h], p: [x + w - r, y + h] },
      { t: "L", p: [x + r, y + h] },
      { t: "C", c1: [x + r - k, y + h], c2: [x, y + h - r + k], p: [x, y + h - r] },
      { t: "L", p: [x, y + r] },
      { t: "C", c1: [x, y + r - k], c2: [x + r - k, y], p: [x + r, y] },
    ],
  }];
}

export function polygon(pts: Vec2[]): Geometry {
  return [{ start: pts[0], closed: true, segs: [...pts.slice(1), pts[0]].map((p) => ({ t: "L" as const, p })) }];
}

/** Regular polygon or star, first point straight up. */
export function radialPoints(c: Vec2, radii: number[], count: number): Vec2[] {
  const n = count * radii.length;
  return Array.from({ length: n }, (_, i) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / n, r = radii[i % radii.length];
    return [c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)] as Vec2;
  });
}

export function line(a: Vec2, b: Vec2): Geometry {
  return [{ start: a, closed: false, segs: [{ t: "L", p: b }] }];
}

// ---------- SVG path data ----------

/** Parse SVG path data into absolute lines and cubics (quadratics and arcs converted). */
export function parsePath(d: string): Geometry {
  const out: Geometry = [];
  let cur: Subpath | null = null;
  let p: Vec2 = [0, 0], start: Vec2 = [0, 0];
  let lastC: Vec2 | null = null, lastQ: Vec2 | null = null;
  const open = (at: Vec2) => {
    cur = { start: at, segs: [], closed: false };
    out.push(cur);
  };
  const seg = (s: Seg) => {
    if (!cur) open(p);
    cur!.segs.push(s);
  };
  for (const { cmd, args } of tokenizePath(d)) {
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    const abs = (x: number, y: number): Vec2 => (rel ? [p[0] + x, p[1] + y] : [x, y]);
    let nextC: Vec2 | null = null, nextQ: Vec2 | null = null;
    switch (C) {
      case "M":
        p = abs(args[0], args[1]);
        start = p;
        open(p);
        break;
      case "L": { const q = abs(args[0], args[1]); seg({ t: "L", p: q }); p = q; break; }
      case "H": { const q: Vec2 = [rel ? p[0] + args[0] : args[0], p[1]]; seg({ t: "L", p: q }); p = q; break; }
      case "V": { const q: Vec2 = [p[0], rel ? p[1] + args[0] : args[0]]; seg({ t: "L", p: q }); p = q; break; }
      case "C": {
        const c1 = abs(args[0], args[1]), c2 = abs(args[2], args[3]), q = abs(args[4], args[5]);
        seg({ t: "C", c1, c2, p: q }); nextC = c2; p = q; break;
      }
      case "S": {
        const c1: Vec2 = lastC ? [2 * p[0] - lastC[0], 2 * p[1] - lastC[1]] : p;
        const c2 = abs(args[0], args[1]), q = abs(args[2], args[3]);
        seg({ t: "C", c1, c2, p: q }); nextC = c2; p = q; break;
      }
      case "Q": {
        const c = abs(args[0], args[1]), q = abs(args[2], args[3]);
        seg(quadToCubic(p, c, q)); nextQ = c; p = q; break;
      }
      case "T": {
        const c: Vec2 = lastQ ? [2 * p[0] - lastQ[0], 2 * p[1] - lastQ[1]] : p;
        const q = abs(args[0], args[1]);
        seg(quadToCubic(p, c, q)); nextQ = c; p = q; break;
      }
      case "A": {
        const q = abs(args[5], args[6]);
        for (const s of arcToCubics(p, args[0], args[1], args[2], !!args[3], !!args[4], q)) seg(s);
        p = q; break;
      }
      case "Z":
        if (cur) {
          const c = cur as Subpath;
          if (!near(p, c.start)) c.segs.push({ t: "L", p: c.start });
          c.closed = true;
        }
        p = start;
        cur = null; // a command after Z starts a new subpath at the start point
        break;
    }
    lastC = nextC;
    lastQ = nextQ;
  }
  return out.filter((s) => s.segs.length > 0);
}

function quadToCubic(p0: Vec2, c: Vec2, p: Vec2): Seg {
  return {
    t: "C",
    c1: [p0[0] + (2 / 3) * (c[0] - p0[0]), p0[1] + (2 / 3) * (c[1] - p0[1])],
    c2: [p[0] + (2 / 3) * (c[0] - p[0]), p[1] + (2 / 3) * (c[1] - p[1])],
    p,
  };
}

/** SVG elliptical arc (endpoint form) as cubics, ≤ 90° each. */
function arcToCubics(p0: Vec2, rx: number, ry: number, phiDeg: number, large: boolean, sweep: boolean, p1: Vec2): Seg[] {
  if (near(p0, p1)) return [];
  rx = Math.abs(rx); ry = Math.abs(ry);
  if (rx < 1e-9 || ry < 1e-9) return [{ t: "L", p: p1 }];
  const phi = (phiDeg * Math.PI) / 180, cos = Math.cos(phi), sin = Math.sin(phi);
  const dx = (p0[0] - p1[0]) / 2, dy = (p0[1] - p1[1]) / 2;
  const x1 = cos * dx + sin * dy, y1 = -sin * dx + cos * dy;
  const lam = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  const co = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cx1 = (co * rx * y1) / ry, cy1 = (-co * ry * x1) / rx;
  const cx = cos * cx1 - sin * cy1 + (p0[0] + p1[0]) / 2, cy = sin * cx1 + cos * cy1 + (p0[1] + p1[1]) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => {
    const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    return a;
  };
  const t1 = ang(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
  let dt = ang((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  const n = Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9);
  const step = dt / n, k = (4 / 3) * Math.tan(step / 4);
  const at = (t: number): Vec2 => [cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos];
  const der = (t: number): Vec2 => [-rx * Math.sin(t) * cos - ry * Math.cos(t) * sin, -rx * Math.sin(t) * sin + ry * Math.cos(t) * cos];
  const out: Seg[] = [];
  for (let i = 0; i < n; i++) {
    const a = t1 + i * step, b = a + step;
    const pa = at(a), pb = i === n - 1 ? p1 : at(b), da = der(a), db = der(b);
    out.push({ t: "C", c1: [pa[0] + k * da[0], pa[1] + k * da[1]], c2: [pb[0] - k * db[0], pb[1] - k * db[1]], p: pb });
  }
  return out;
}

/** opentype.js path commands (already y-down) to subpaths. */
export function fromCommands(cmds: { type: string; x?: number; y?: number; x1?: number; y1?: number; x2?: number; y2?: number }[]): Geometry {
  const out: Geometry = [];
  let cur: Subpath | null = null;
  let p: Vec2 = [0, 0];
  for (const c of cmds) {
    if (c.type === "M") {
      p = [c.x!, c.y!];
      cur = { start: p, segs: [], closed: false };
      out.push(cur);
    } else if (c.type === "L") {
      const q: Vec2 = [c.x!, c.y!];
      if (!near(p, q)) cur?.segs.push({ t: "L", p: q });
      p = q;
    } else if (c.type === "Q") {
      const q: Vec2 = [c.x!, c.y!];
      cur?.segs.push(quadToCubic(p, [c.x1!, c.y1!], q));
      p = q;
    } else if (c.type === "C") {
      const q: Vec2 = [c.x!, c.y!];
      cur?.segs.push({ t: "C", c1: [c.x1!, c.y1!], c2: [c.x2!, c.y2!], p: q });
      p = q;
    } else if (c.type === "Z" && cur) {
      if (!near(p, cur.start)) cur.segs.push({ t: "L", p: cur.start });
      cur.closed = true;
      p = cur.start;
    }
  }
  return out.filter((s) => s.segs.length > 0);
}

// ---------- path data ----------

const ARGS: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };

export interface RawCommand { cmd: string; args: number[] }

/** Tokenize SVG path data into commands with their argument groups (implicit repeats expanded). Throws on bad data. */
export function tokenizePath(d: string): RawCommand[] {
  const re = /([MmLlHhVvCcSsQqTtAaZz])|([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)|([\s,]+)|(.)/g;
  const out: RawCommand[] = [];
  let cur: RawCommand | null = null;
  let m: RegExpExecArray | null;
  const tokens: (string | number)[] = [];
  while ((m = re.exec(d))) {
    if (m[1]) tokens.push(m[1]);
    else if (m[2]) tokens.push(Number(m[2]));
    else if (m[4]) throw new Error(`unexpected "${m[4]}" in path data`);
  }
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (typeof t === "string") {
      cur = { cmd: t, args: [] };
      i++;
      const n = ARGS[t.toLowerCase()];
      if (n === 0) {
        out.push(cur);
        cur = null;
        continue;
      }
      let first = true;
      while (i < tokens.length && typeof tokens[i] === "number") {
        const args: number[] = [];
        while (args.length < n && i < tokens.length && typeof tokens[i] === "number") args.push(tokens[i++] as number);
        if (args.length < n) throw new Error(`"${t}" needs ${n} numbers per segment`);
        // after the first pair, M/m continue as L/l
        const cmd = !first && (t === "M" || t === "m") ? (t === "M" ? "L" : "l") : t;
        out.push({ cmd, args });
        first = false;
      }
      if (first) throw new Error(`"${t}" has no numbers`);
      cur = null;
    } else {
      if (!out.length) throw new Error("path data must start with M");
      throw new Error(`number ${t} without a command`);
    }
  }
  if (!out.length || out[0].cmd.toLowerCase() !== "m") throw new Error("path data must start with M or m");
  return out;
}

export function pathDataError(d: string): string | null {
  try {
    tokenizePath(d);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
