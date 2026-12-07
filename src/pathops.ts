// Path operations (booleans, offset, outline stroke, simplify) through paper.js, which works on
// cubics natively and is pure JS: no WASM init, runs in the Worker and under plain node alike.
// Geometry goes in and comes out as our own subpaths, so anchors, bounds and toD() work on results.

import paperCore from "paper/dist/paper-core.min.js";
import type { Paint, Stroke, Vec2 } from "./base.ts";
import type { Geometry, Seg, Subpath } from "./geometry.ts";
import type { Node } from "./layers/kind.ts";

// ---------- the slice of paper.js this file uses ----------

interface PPoint { x: number; y: number }
interface PCurve { point1: PPoint; point2: PPoint; handle1: PPoint; handle2: PPoint; hasHandles(): boolean }
interface PItem {
  className: string;
  children?: PItem[];
  curves?: PCurve[];
  closed?: boolean;
  isEmpty(): boolean;
  fillRule: string;
  dashArray: number[];
  unite(o: PItem, opt: object): PItem;
  subtract(o: PItem, opt: object): PItem;
  intersect(o: PItem, opt: object): PItem;
  exclude(o: PItem, opt: object): PItem;
  offset(d: number, opt: object): PItem;
  outline(opt: object): PItem;
  flatten(flatness: number): void;
  simplify(tolerance: number): boolean;
  clone(opt: object): PItem;
}
interface PScope {
  setup(size: unknown): void;
  Size: new (w: number, h: number) => unknown;
  Segment: new (point: number[], handleIn?: number[], handleOut?: number[]) => unknown;
  Path: new (props: object) => PItem;
  CompoundPath: new (props: object) => PItem;
}
interface PPaper { PaperScope: new () => PScope }

let scope: PScope | null = null;
function P(): PScope {
  if (!scope) {
    scope = new (paperCore as unknown as PPaper).PaperScope();
    scope.setup(new scope.Size(1, 1));
  }
  return scope;
}

const NO = { insert: false };

// ---------- Geometry <-> paper ----------

const near = (a: Vec2, b: Vec2) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
const sub = (a: Vec2, b: Vec2) => [a[0] - b[0], a[1] - b[1]];

function toPath(s: Subpath, close: boolean): PItem {
  const p = P();
  // [point, handleIn, handleOut], handles relative to the point
  const pts: { at: Vec2; hin?: Vec2; hout?: Vec2 }[] = [{ at: s.start }];
  const closed = s.closed || close;
  s.segs.forEach((x, i) => {
    const prev = pts[pts.length - 1];
    if (x.t === "C") prev.hout = x.c1;
    const closing = closed && i === s.segs.length - 1 && near(x.p, s.start) && pts.length > 1;
    if (closing) {
      if (x.t === "C") pts[0].hin = x.c2;
      return;
    }
    pts.push({ at: x.p, ...(x.t === "C" ? { hin: x.c2 } : {}) });
  });
  const segments = pts.map((q) => new p.Segment(q.at, q.hin ? sub(q.hin, q.at) : undefined, q.hout ? sub(q.hout, q.at) : undefined));
  return new p.Path({ segments, closed, insert: false });
}

/** Our geometry as one paper item. `close` closes open subpaths, the way SVG fills them. */
export function toPaper(g: Geometry, fillRule: "nonzero" | "evenodd" = "nonzero", close = false): PItem {
  const p = P();
  const kids = g.filter((s) => s.segs.length).map((s) => toPath(s, close));
  const item = kids.length === 1 ? kids[0] : new p.CompoundPath({ children: kids, insert: false });
  item.fillRule = fillRule;
  return item;
}

const pt = (q: PPoint): Vec2 => [q.x, q.y];

export function fromPaper(item: PItem | null): Geometry {
  if (!item) return [];
  if (item.children && item.className !== "Path") return item.children.flatMap((c) => fromPaper(c));
  const curves = item.curves ?? [];
  if (!curves.length) return [];
  const segs: Seg[] = curves.map((c) => {
    const a = pt(c.point1), b = pt(c.point2);
    if (!c.hasHandles()) return { t: "L", p: b };
    return { t: "C", c1: [a[0] + c.handle1.x, a[1] + c.handle1.y], c2: [b[0] + c.handle2.x, b[1] + c.handle2.y], p: b };
  });
  return [{ start: pt(curves[0].point1), segs, closed: !!item.closed }];
}

// ---------- what a source node draws ----------

const visible = (n: Node) => !(n.layer.hidden && n.ref === n.layer.id);

function fold(items: (PItem | null)[], op: (a: PItem, b: PItem) => PItem): PItem | null {
  let acc: PItem | null = null;
  for (const it of items) if (it) acc = acc ? op(acc, it) : it;
  return acc;
}
const unite = (a: PItem, b: PItem) => a.unite(b, NO);

/** The filled area a node draws (shapes, text glyphs, groups with their clip, repeat instances), as one item. */
export function areaOf(n: Node): PItem | null {
  if (!visible(n)) return null;
  if (n.geometry) return n.geometry.length ? toPaper(n.geometry, n.fillRule, true) : null;
  if (n.text) {
    const glyphs = n.text.glyphs.filter((g) => !g.override?.hidden).flatMap((g) => g.geometry);
    return glyphs.length ? toPaper(glyphs, "nonzero", true) : null;
  }
  const inside = fold((n.children ?? []).map(areaOf), unite);
  if (inside && n.clip?.geometry) return inside.intersect(toPaper(n.clip.geometry, n.clip.fillRule, true), NO);
  return inside;
}

/** Every stroke a node draws, outlined and united. */
export function strokeAreaOf(n: Node): PItem | null {
  if (!visible(n)) return null;
  const s = n.layer.stroke as Stroke | null | undefined;
  const own = (g: Geometry) => {
    if (!s || !g.length) return null;
    const item = toPaper(g);
    if (s.dash?.length) item.dashArray = s.dash;
    return item.outline({ width: s.width ?? 1, cap: s.cap ?? "butt", join: s.join ?? "miter", ...NO });
  };
  if (n.geometry) return own(n.geometry);
  if (n.text) return own(n.text.glyphs.filter((g) => !g.override?.hidden).flatMap((g) => g.geometry));
  const inside = fold((n.children ?? []).map(strokeAreaOf), unite);
  if (inside && n.clip?.geometry) return inside.intersect(toPaper(n.clip.geometry, n.clip.fillRule, true), NO);
  return inside;
}

/** The first stroke color a node draws with (an outline's default fill). */
export function strokePaintOf(n: Node): Paint | undefined {
  const s = n.layer.stroke as Stroke | null | undefined;
  if (s) return s.color;
  for (const c of n.children ?? []) {
    const p = strokePaintOf(c);
    if (p !== undefined) return p;
  }
  return undefined;
}

// ---------- the operations ----------

export type BoolOp = "union" | "subtract" | "intersect" | "exclude";
export const BOOL_OPS: BoolOp[] = ["union", "subtract", "intersect", "exclude"];

export function boolean(op: BoolOp, items: (PItem | null)[]): Geometry {
  if (op === "union") return fromPaper(fold(items, unite));
  const [first, ...rest] = items;
  if (!first) return [];
  let acc: PItem | null = first;
  for (const it of rest) {
    if (op === "subtract") {
      if (it) acc = acc.subtract(it, NO);
    } else if (op === "intersect") {
      if (!it) return [];
      acc = acc.intersect(it, NO);
    } else if (it) acc = acc.exclude(it, NO);
    if (!acc) return [];
  }
  return fromPaper(acc);
}

export type Join = "miter" | "round" | "bevel";

/** Grows (distance > 0) or shrinks closed areas; open paths move along their normals. */
export function offset(n: Node, distance: number, join: Join): Geometry {
  // a bare open path (a line, a stroke-only curve) offsets as a curve; anything else as the area it fills
  const open = n.geometry && n.geometry.some((s) => !s.closed) && visible(n);
  const item = open ? toPaper(n.geometry!, n.fillRule) : areaOf(n);
  if (!item) return [];
  if (distance === 0) return fromPaper(item);
  return fromPaper(item.offset(distance, { join, ...NO }));
}

// ---------- simplify ----------
// paper.js's simplify() rounds corners and collapses closed loops, so it only ever fits open runs
// here: each subpath is cut at its real corners (a sharp turn between two segments that are long
// next to the tolerance), each run is sampled densely and refit, and straight fits become lines.

const dist = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const unit = (a: Vec2, b: Vec2): Vec2 => {
  const d = dist(a, b) || 1;
  return [(b[0] - a[0]) / d, (b[1] - a[1]) / d];
};
const cubicPt = (a: Vec2, s: Extract<Seg, { t: "C" }>, t: number): Vec2 => {
  const u = 1 - t, w0 = u * u * u, w1 = 3 * u * u * t, w2 = 3 * u * t * t, w3 = t * t * t;
  return [w0 * a[0] + w1 * s.c1[0] + w2 * s.c2[0] + w3 * s.p[0], w0 * a[1] + w1 * s.c1[1] + w2 * s.c2[1] + w3 * s.p[1]];
};

function simplifySub(s: Subpath, tol: number): Subpath {
  const segs = s.segs.slice();
  if (s.closed && !near(segs[segs.length - 1].p, s.start)) segs.push({ t: "L", p: s.start });
  const n = segs.length;
  const from = (i: number) => (i === 0 ? s.start : segs[i - 1].p);
  const len = (i: number) => {
    const x = segs[i], a = from(i);
    return x.t === "L" ? dist(a, x.p) : dist(a, x.c1) + dist(x.c1, x.c2) + dist(x.c2, x.p);
  };
  const tanOut = (i: number) => {
    const x = segs[i], a = from(i);
    return unit(a, x.t === "C" ? (!near(x.c1, a) ? x.c1 : !near(x.c2, a) ? x.c2 : x.p) : x.p);
  };
  const tanIn = (i: number) => {
    const x = segs[i];
    return unit(x.t === "C" ? (!near(x.c2, x.p) ? x.c2 : !near(x.c1, x.p) ? x.c1 : from(i)) : from(i), x.p);
  };
  // anchor k sits between segment k-1 and segment k (anchor 0 only on closed subpaths)
  const corner = (k: number) => {
    const a = (k - 1 + n) % n, b = k % n, u = tanIn(a), v = tanOut(b);
    return u[0] * v[0] + u[1] * v[1] < Math.cos(Math.PI / 6) && len(a) > 4 * tol && len(b) > 4 * tol;
  };
  let cuts: number[];
  let smoothCuts = false;
  if (s.closed) {
    cuts = Array.from({ length: n }, (_, k) => k).filter(corner);
    if (!cuts.length) {
      if (n < 3) return s;
      cuts = [0, Math.floor(n / 2)];
      smoothCuts = true;
    }
  } else cuts = [0, ...Array.from({ length: n - 1 }, (_, k) => k + 1).filter(corner), n];

  const runs: [number, number][] = s.closed ? cuts.map((c, i) => [c, i + 1 < cuts.length ? cuts[i + 1] : cuts[0] + n]) : cuts.slice(1).map((c, i) => [cuts[i], c]);
  const step = Math.max(tol, 0.5);
  const out: Seg[] = [];
  const ends: number[] = [];
  for (const [a, b] of runs) {
    if (b - a === 1) {
      out.push(segs[a % n]);
      ends.push(out.length);
      continue;
    }
    const pts: Vec2[] = [from(a % n)];
    for (let j = a; j < b; j++) {
      const i = j % n, x = segs[i], k = Math.min(200, Math.max(x.t === "C" ? 8 : 1, Math.ceil(len(i) / step)));
      for (let q = 1; q <= k; q++) pts.push(x.t === "L" ? lerp(from(i), x.p, q / k) : cubicPt(from(i), x, q / k));
    }
    const fit = toPath({ start: pts[0], segs: pts.slice(1).map((p) => ({ t: "L", p })), closed: false }, false);
    fit.simplify(tol * tol); // paper compares squared distances
    const refit = fromPaper(fit)[0]?.segs ?? [];
    // never more anchors than the run had
    if (!refit.length || refit.length >= b - a) for (let j = a; j < b; j++) out.push(segs[j % n]);
    else for (const x of refit) out.push(straight(out.length ? out[out.length - 1].p : pts[0], x));
    ends.push(out.length);
  }
  // the cuts of a closed path with no corners are ours, not the shape's: keep them smooth
  if (smoothCuts) for (const e of ends) alignAt(out, e - 1);
  const start = from(cuts[0] % n);
  return { start, segs: out, closed: s.closed };
}

const lerp = (a: Vec2, b: Vec2, t: number): Vec2 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

/** A cubic whose handles lie on its chord is a line. */
function straight(a: Vec2, x: Seg): Seg {
  if (x.t === "L") return x;
  const d = dist(a, x.p);
  if (d < 1e-9) return x;
  const off = (c: Vec2) => Math.abs((x.p[0] - a[0]) * (c[1] - a[1]) - (x.p[1] - a[1]) * (c[0] - a[0])) / d;
  return off(x.c1) < 0.01 && off(x.c2) < 0.01 ? { t: "L", p: x.p } : x;
}

/** Makes the handles either side of out[i]'s end point collinear (a smooth join). */
function alignAt(out: Seg[], i: number) {
  const x = out[i], y = out[(i + 1) % out.length];
  if (!x || !y || x.t !== "C" || y.t !== "C") return;
  const d = unit(x.c2, y.c1);
  const li = dist(x.c2, x.p), lo = dist(y.c1, x.p);
  x.c2 = [x.p[0] - d[0] * li, x.p[1] - d[1] * li];
  y.c1 = [x.p[0] + d[0] * lo, x.p[1] + d[1] * lo];
}

/** Fewer anchors: each run between corners refit with cubics that stay within `tolerance` px. */
export function simplify(g: Geometry, tolerance: number): Geometry {
  return g.filter((s) => s.segs.length).map((s) => simplifySub(s, tolerance));
}

/** Every subpath a node draws, as-is (for simplify and open-path offsets). */
export function outlineOf(n: Node): Geometry {
  if (!visible(n)) return [];
  if (n.geometry) return n.geometry;
  if (n.text) return n.text.glyphs.filter((g) => !g.override?.hidden).flatMap((g) => g.geometry);
  return (n.children ?? []).flatMap(outlineOf);
}
