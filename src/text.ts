// Type setting: text layers become glyph outlines, using fonts the caller has already loaded.
// Shaping is fontkit's OpenType engine (GSUB/GPOS: kerning, ligatures, contextual alternates,
// features) on fonts parsed by src/fonts.ts, with variable axes applied per layer. Pure JS and
// environment-neutral: this file never fetches or imports fontkit itself.

import type { FontSpec, GlyphOverride, TextLayer, Vec2, VectorDoc } from "./schema.ts";
import { type Box, type Geometry, type Matrix, about, bounds, center, fromCommands, mul, rotateM, scaleM, transform, translate, unionBox } from "./geometry.ts";

// ---------- the slice of fontkit this file uses ----------

export interface FkGlyph {
  id: number;
  codePoints: number[];
  path: { commands: { command: string; args: number[] }[] };
}
export interface FkPosition { xAdvance: number; yAdvance: number; xOffset: number; yOffset: number }
export interface FkAxis { name: string; min: number; default: number; max: number }
export interface FkFont {
  unitsPerEm: number;
  ascent: number;
  descent: number;
  variationAxes: Record<string, FkAxis>;
  availableFeatures: string[];
  layout(text: string, features?: Record<string, boolean>): { glyphs: FkGlyph[]; positions: FkPosition[] };
  getVariation(coords: Record<string, number>): FkFont;
}

/** A parsed font file: a variable font (axes applied per layer) or one static weight. */
export interface LoadedFont {
  font: FkFont;
  variable: boolean;
  /** Why this isn't quite what was asked for (e.g. a static fallback). */
  note?: string;
  /** A fallback after a network failure: don't pin renders made with it. */
  retry?: boolean;
}
/** Loaded fonts by fontKey; a string is why that font couldn't load. */
export type FontSet = Map<string, LoadedFont | string>;

export interface ResolvedFont { family: string; weight: number; style: "normal" | "italic"; axes?: Record<string, number> }

/** Variable requests share one file per family and style; the weight only matters for a static fallback. */
export const fontKey = (f: ResolvedFont) => (f.axes ? `${f.family}|vf|${f.style}|${Math.round(f.axes.wght ?? f.weight)}` : `${f.family}|${f.weight}|${f.style}`);

export function resolveFont(doc: VectorDoc, f: string | FontSpec): ResolvedFont {
  const spec = typeof f === "string" ? doc.fonts?.[f] : f;
  return {
    family: spec?.family ?? "Inter",
    weight: spec?.weight ?? 400,
    style: spec?.style ?? "normal",
    ...(spec?.axes && typeof spec.axes === "object" ? { axes: { ...spec.axes } } : {}),
  };
}

/** Every font the doc's text layers need, once each. */
export function fontsNeeded(doc: VectorDoc): ResolvedFont[] {
  const out = new Map<string, ResolvedFont>();
  const lists = [...(doc.artboards ?? []).map((ab) => ab.layers), ...Object.values(doc.symbols ?? {}).map((s) => s?.layers)];
  for (const layers of lists) for (const l of layers ?? []) {
    if (l?.type !== "text") continue;
    const r = resolveFont(doc, l.font);
    out.set(fontKey(r), r);
  }
  return [...out.values()];
}

// ---------- variable instances ----------

const instances = new WeakMap<FkFont, Map<string, FkFont>>();

function instanceOf(font: FkFont, coords: Record<string, number>): FkFont {
  const key = Object.keys(coords).sort().map((k) => `${k}=${coords[k]}`).join(",");
  let m = instances.get(font);
  if (!m) instances.set(font, (m = new Map()));
  let v = m.get(key);
  if (!v) {
    v = font.getVariation(coords);
    m.set(key, v);
    while (m.size > 32) m.delete(m.keys().next().value!);
  }
  return v;
}

const fmtAxes = (axes: Record<string, FkAxis>) => Object.entries(axes).map(([t, a]) => `${t} ${a.min}–${a.max}`).join(", ");

/** Axis coordinates for a layer: asked-for values clamped to the font's ranges, weight → wght, opsz → size. */
function coordsFor(font: FkFont, f: ResolvedFont, size: number, warn: (m: string) => void): Record<string, number> {
  const axes = font.variationAxes ?? {};
  const asked = f.axes ?? {};
  const want: Record<string, number> = { ...asked };
  if (want.wght == null && axes.wght) want.wght = f.weight;
  if (want.opsz == null && axes.opsz) want.opsz = size; // optical sizing follows the size, like CSS's font-optical-sizing: auto
  const out: Record<string, number> = {};
  for (const [tag, v] of Object.entries(want)) {
    const a = axes[tag];
    if (!a) {
      if (tag in asked) warn(`${f.family} has no ${tag} axis (axes: ${fmtAxes(axes) || "none"})`);
      continue;
    }
    const c = Math.min(a.max, Math.max(a.min, v));
    if (c !== v && tag in asked) warn(`${f.family} ${tag} ${v} is outside ${a.min}–${a.max}; used ${c}`);
    out[tag] = c;
  }
  for (const [tag, a] of Object.entries(axes)) if (out[tag] == null) out[tag] = a.default;
  return out;
}

// ---------- the set text ----------

export interface SetGlyph {
  /** The number of its first character among the text's visible characters (1-based, whitespace skipped). */
  n: number;
  /** The characters it draws: one, or several for a ligature. */
  chars: string;
  line: number;
  geometry: Geometry;
  box: Box | null;
  override?: GlyphOverride;
}

export interface SetText {
  glyphs: SetGlyph[];
  lines: { text: string; width: number; baseline: number }[];
  box: Box | null;
  font: ResolvedFont;
  /** "Fraunces 800", or "Fraunces (variable: wght 650, opsz 72)". */
  label: string;
  ascent: number;
  descent: number;
  missing: string[];
  /** Problems worth telling the agent about (axes, features, overset text). */
  notes: string[];
  /** Extra measured facts (overset text, axes used, the font's features, the guide path). */
  facts: Record<string, unknown>;
  error?: string;
}

/** One shaped glyph, in its own frame: pen at the origin, baseline at y = 0, y down. */
interface Item {
  chars: string;
  /** First visible character's number, or 0 for whitespace. */
  n: number;
  space: boolean;
  /** Advance in px, tracking included. */
  adv: number;
  geometry: Geometry;
}

const isSpace = (s: string) => !s.trim();

function shape(font: FkFont, text: string, features: Record<string, boolean>, k: number, track: number, missing: Set<string>): Item[] {
  if (!text) return [];
  const cps = [...text];
  const run = font.layout(text, features);
  const out: Item[] = [];
  // map glyphs back to characters: each glyph covers as many code points as it was made from
  const counts = run.glyphs.map((g) => Math.max(1, g.codePoints?.length ?? 1));
  const total = counts.reduce((a, b) => a + b, 0);
  let ci = 0;
  run.glyphs.forEach((g, i) => {
    const take = total === cps.length ? counts[i] : i === run.glyphs.length - 1 ? Math.max(1, cps.length - ci) : 1;
    const chars = cps.slice(ci, ci + take).join("");
    ci += take;
    if (g.id === 0 && !isSpace(chars)) missing.add(chars);
    const pos = run.positions[i];
    const ox = (pos?.xOffset ?? 0) * k, oy = (pos?.yOffset ?? 0) * k;
    const cmds = (g.path?.commands ?? []).map((c) => toCmd(c, k, ox, oy));
    const space = isSpace(chars);
    out.push({ chars, n: 0, space, adv: (pos?.xAdvance ?? 0) * k + track, geometry: space ? [] : fromCommands(cmds) });
  });
  return out;
}

function toCmd(c: { command: string; args: number[] }, k: number, ox: number, oy: number) {
  const a = c.args;
  const X = (i: number) => ox + a[i] * k, Y = (i: number) => -(oy + a[i] * k);
  switch (c.command) {
    case "moveTo": return { type: "M", x: X(0), y: Y(1) };
    case "lineTo": return { type: "L", x: X(0), y: Y(1) };
    case "quadraticCurveTo": return { type: "Q", x1: X(0), y1: Y(1), x: X(2), y: Y(3) };
    case "bezierCurveTo": return { type: "C", x1: X(0), y1: Y(1), x2: X(2), y2: Y(3), x: X(4), y: Y(5) };
    default: return { type: "Z" };
  }
}

/** Greedy line breaking at spaces; a word wider than the box breaks between glyphs. */
function wrap(items: Item[], width: number, track: number): Item[][] {
  const lines: Item[][] = [];
  let cur: Item[] = [];
  const w = (xs: Item[]) => {
    let end = xs.length;
    while (end > 0 && xs[end - 1].space) end--;
    let s = 0;
    for (let i = 0; i < end; i++) s += xs[i].adv;
    return end ? s - track : 0;
  };
  let i = 0;
  while (i < items.length) {
    if (items[i].space) {
      if (cur.length) cur.push(items[i]);
      i++;
      continue;
    }
    let j = i;
    while (j < items.length && !items[j].space) j++;
    const word = items.slice(i, j);
    if (cur.length && w([...cur, ...word]) > width + 1e-6) {
      lines.push(cur);
      cur = [];
    }
    if (!cur.length && w(word) > width + 1e-6) {
      // a word that can't fit on its own line: break it between glyphs
      for (const g of word) {
        if (cur.length && w([...cur, g]) > width + 1e-6) {
          lines.push(cur);
          cur = [];
        }
        cur.push(g);
      }
    } else cur.push(...word);
    i = j;
  }
  lines.push(cur);
  return lines;
}

// ---------- type on a path ----------

interface Guide { pts: Vec2[]; len: number[]; total: number; closed: boolean }

function flatten(g: Geometry, reverse: boolean): Guide | null {
  const s = g[0];
  if (!s) return null;
  const pts: Vec2[] = [s.start];
  let p = s.start;
  for (const x of s.segs) {
    if (x.t === "L") pts.push(x.p);
    else {
      const ctrl = Math.hypot(x.c1[0] - p[0], x.c1[1] - p[1]) + Math.hypot(x.c2[0] - x.c1[0], x.c2[1] - x.c1[1]) + Math.hypot(x.p[0] - x.c2[0], x.p[1] - x.c2[1]);
      const n = Math.min(256, Math.max(8, Math.ceil(ctrl / 2)));
      for (let i = 1; i <= n; i++) {
        const t = i / n, u = 1 - t;
        const b = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
        pts.push([b[0] * p[0] + b[1] * x.c1[0] + b[2] * x.c2[0] + b[3] * x.p[0], b[0] * p[1] + b[1] * x.c1[1] + b[2] * x.c2[1] + b[3] * x.p[1]]);
      }
    }
    p = x.p;
  }
  if (s.closed && (p[0] !== s.start[0] || p[1] !== s.start[1])) pts.push(s.start);
  if (reverse) pts.reverse();
  const len = [0];
  for (let i = 1; i < pts.length; i++) len.push(len[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const total = len[len.length - 1];
  return total > 0 ? { pts, len, total, closed: s.closed } : null;
}

/** Point and tangent (degrees) at distance s along the guide; null past the ends of an open guide. */
function along(g: Guide, s: number): { p: Vec2; angle: number } | null {
  if (g.closed) s = ((s % g.total) + g.total) % g.total;
  else if (s < -1e-6 || s > g.total + 1e-6) return null;
  let lo = 0, hi = g.len.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (g.len[mid] <= s) lo = mid;
    else hi = mid;
  }
  // skip zero-length steps so the tangent is defined
  let a = lo, b = hi;
  while (b < g.pts.length - 1 && g.len[b] - g.len[a] < 1e-9) b++;
  while (a > 0 && g.len[b] - g.len[a] < 1e-9) a--;
  const seg = g.len[b] - g.len[a] || 1;
  const t = Math.min(1, Math.max(0, (s - g.len[a]) / seg));
  const [p0, p1] = [g.pts[a], g.pts[b]];
  return { p: [p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t], angle: (Math.atan2(p1[1] - p0[1], p1[0] - p0[0]) * 180) / Math.PI };
}

// ---------- setText ----------

/**
 * Lay out a text layer in artboard coordinates (before the layer's own transform).
 * `guide` is the built geometry of the layer named by `on`, for type on a path.
 */
export function setText(doc: VectorDoc, l: TextLayer, fonts: FontSet, guide?: Geometry): SetText {
  const font = resolveFont(doc, l.font);
  const loaded = fonts.get(fontKey(font));
  const notes: string[] = [];
  const label0 = `${font.family} ${font.weight}${font.style === "italic" ? " italic" : ""}`;
  const empty: SetText = { glyphs: [], lines: [], box: null, font, label: label0, ascent: 0, descent: 0, missing: [], notes, facts: {} };
  if (!loaded || typeof loaded === "string") return { ...empty, error: typeof loaded === "string" ? loaded : `font ${font.family} ${font.weight} ${font.style} isn't loaded` };
  if (loaded.note) notes.push(loaded.note);

  let ot = loaded.font, label = label0;
  const facts: Record<string, unknown> = {};
  if (loaded.variable) {
    const coords = coordsFor(ot, font, l.size, (m) => notes.push(m));
    ot = instanceOf(ot, coords);
    label = `${font.family}${font.style === "italic" ? " italic" : ""} (variable: ${Object.entries(coords).map(([t, v]) => `${t} ${Math.round(v * 100) / 100}`).join(", ")})`;
    facts.axes = coords;
  }
  const available = [...new Set(ot.availableFeatures ?? [])].sort();
  facts.features = available;

  const size = l.size, k = size / ot.unitsPerEm;
  const track = ((l.tracking ?? 0) / 1000) * size;
  const leading = l.leading ?? size * 1.2;
  const align = l.align ?? "start";
  const features: Record<string, boolean> = { ...(l.features ?? {}) };
  if (l.kerning === false) features.kern = false;
  // like CSS: letter-spacing turns off optional ligatures unless asked for
  if (track !== 0 && features.liga == null) features.liga = false;
  for (const [tag, on] of Object.entries(l.features ?? {})) {
    if (on && !available.includes(tag)) notes.push(`${font.family} has no ${tag} feature (it has: ${available.join(", ") || "none"})`);
  }

  // shape each paragraph, numbering glyphs by their first visible character
  let n = 0;
  const missing = new Set<string>(); // characters set in .notdef
  const paragraphs = l.text.split("\n").map((p) => {
    const items = shape(ot, p, features, k, track, missing);
    for (const it of items) {
      if (it.space) continue;
      it.n = n + 1;
      n += [...it.chars].filter((c) => !isSpace(c)).length;
    }
    return items;
  });

  const ascent = ot.ascent * k, descent = -ot.descent * k;
  const out: SetGlyph[] = [];
  const lines: SetText["lines"] = [];
  const overset: string[] = [];
  const lineWidth = (xs: Item[]) => {
    let end = xs.length;
    while (end > 0 && xs[end - 1].space) end--;
    let s = 0;
    for (let i = 0; i < end; i++) s += xs[i].adv;
    return { end, width: end ? s - track : 0 };
  };
  const place = (it: Item, m: Matrix, line: number) => {
    if (it.space || !it.geometry.length) return;
    const geometry = transform(it.geometry, m);
    out.push({ n: it.n, chars: it.chars, line, geometry, box: bounds(geometry), override: l.glyphs?.[String(it.n)] });
  };

  const g = l.on && guide ? flatten(guide, l.side === "right") : null;
  if (l.on && !g) notes.push(`"${l.on}" has no length to set type on; drew ${l.id} as point text`);

  if (g) {
    // type on a path: one line along the guide, newlines read as spaces
    const items = paragraphs.flatMap((p, i) => (i ? [{ chars: "\n", n: 0, space: true, adv: 0, geometry: [] } as Item, ...p] : p));
    const { end, width } = lineWidth(items);
    const glyphCount = items.slice(0, end).length;
    let s0 = l.offset ?? 0, extra = 0;
    if (align === "center") s0 = (l.offset ?? g.total / 2) - width / 2;
    else if (align === "end") s0 = (l.offset ?? g.total) - width;
    else if (align === "justify" && glyphCount > 1) {
      const room = (g.closed ? g.total : g.total - s0) - width;
      extra = g.closed ? room / glyphCount : room / (glyphCount - 1);
    }
    let x = 0;
    const text: string[] = [];
    items.slice(0, end).forEach((it) => {
      const start = s0 + x;
      const off = g.closed ? x + it.adv > g.total + 1e-6 : start < -1e-6 || start + it.adv > g.total + 1e-6;
      const at = off ? null : along(g, start + it.adv / 2);
      if (!at) {
        if (!it.space || overset.length) overset.push(it.chars);
      } else {
        place(it, mul(translate(at.p[0], at.p[1]), mul(rotateM(at.angle), translate(-it.adv / 2, 0))), 1);
        text.push(it.chars);
      }
      x += it.adv + extra;
    });
    lines.push({ text: text.join(""), width, baseline: NaN });
    facts.path = { on: l.on, length: Math.round(g.total * 100) / 100, start: Math.round(s0 * 100) / 100, side: l.side ?? "left" };
  } else {
    const box = l.box;
    const top = l.at[1];
    let li = 0;
    paragraphs.forEach((items) => {
      const broken = box ? wrap(items, box[0], track) : [items];
      broken.forEach((xs, bi) => {
        const baseline = box ? top + ascent + li * leading : l.at[1] + li * leading;
        li++;
        const { end, width } = lineWidth(xs);
        const text = xs.slice(0, end).map((x) => x.chars).join("");
        if (box && baseline + descent > top + box[1] + 1e-6) {
          overset.push(text);
          return;
        }
        let x0: number, extra = 0;
        const last = bi === broken.length - 1;
        if (box) {
          const room = box[0] - width;
          x0 = l.at[0] + (align === "center" ? room / 2 : align === "end" ? room : 0);
          const gaps = xs.slice(0, end).filter((x) => x.space).length;
          if (align === "justify" && !last && gaps) extra = room / gaps;
        } else x0 = l.at[0] - (align === "center" ? width / 2 : align === "end" ? width : 0);
        lines.push({ text, width: width + (extra ? box![0] - width : 0), baseline });
        let x = x0;
        xs.slice(0, end).forEach((it) => {
          place(it, translate(x, baseline), li);
          x += it.adv + (it.space ? extra : 0);
        });
      });
    });
    if (box) facts.box = { x: l.at[0], y: top, w: box[0], h: box[1] };
  }
  if (overset.length) {
    const rest = overset.join(l.on ? "" : "\n").trim();
    facts.overflow = rest;
    notes.push(`${rest.length} characters don't fit ${l.on ? `along "${l.on}"` : "the box"} and aren't drawn: ${JSON.stringify(rest.length > 40 ? rest.slice(0, 40) + "…" : rest)}`);
  }

  // overrides keyed inside a ligature
  const spans = out.map((x) => [x.n, x.n + [...x.chars].length - 1, x] as const);
  for (const key of Object.keys(l.glyphs ?? {})) {
    const k2 = Number(key);
    const hit = spans.find(([a, b]) => k2 > a && k2 <= b);
    if (hit) notes.push(`glyph ${key} is inside glyph ${hit[0]} (the ligature "${hit[2].chars}"); key the override by ${hit[0]}, or turn the ligature off with features: {liga: false}`);
  }

  // per-glyph adjustments, about each glyph's own center
  for (const gl of out) {
    const o = gl.override;
    if (!o || !gl.box) continue;
    let m = scaleM(o.scale ?? 1, o.scale ?? 1);
    if (o.rotate) m = mul(rotateM(o.rotate), m);
    m = about(m, center(gl.box));
    if (o.move) m = mul(translate(o.move[0], o.move[1]), m);
    gl.geometry = transform(gl.geometry, m);
    gl.box = bounds(gl.geometry);
  }
  return {
    glyphs: out,
    lines,
    box: unionBox(out.filter((x) => !x.override?.hidden).map((x) => x.box)),
    font,
    label,
    ascent,
    descent,
    missing: [...missing],
    notes,
    facts,
  };
}

export function moveGlyphs(t: SetText, f: (g: Geometry) => Geometry): SetText {
  const glyphs = t.glyphs.map((g) => {
    const geometry = f(g.geometry);
    return { ...g, geometry, box: bounds(geometry) };
  });
  return { ...t, glyphs, box: unionBox(glyphs.filter((g) => !g.override?.hidden).map((g) => g.box)) };
}

export type { Vec2 };
