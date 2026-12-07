// The doc as SVG, plus measured facts for every ref. Pure and synchronous once fonts are loaded,
// so the Worker (MCP, the viewer's API) and any future client build the same thing.

import type { Artboard, Gradient, Layer, Paint, Stroke, Vec2, VectorDoc } from "./schema.ts";
import { childrenOf, instanceCount } from "./schema.ts";
import {
  type Anchor, type Box, type Geometry, type Matrix, IDENTITY, about, anchors, area, bounds, center, ellipse, isIdentity, line, mul,
  parsePath, polygon, radialPoints, rect, rotateM, scaleM, toD, transform, translate, unionBox,
} from "./geometry.ts";
import { type FontSet, type SetText, moveGlyphs, setText } from "./text.ts";

// ---------- the built tree ----------

interface Node {
  layer: Layer;
  /** data-ref: the layer id, or <repeat>:<n> for an instance wrapper. */
  ref: string;
  geometry?: Geometry;
  text?: SetText;
  children?: Node[];
  clip?: Node;
}

function nodeBox(n: Node): Box | null {
  if (n.layer.hidden && n.ref === n.layer.id) return null;
  if (n.geometry) return bounds(n.geometry);
  if (n.text) return n.text.box;
  if (n.clip) return n.clip.geometry ? bounds(n.clip.geometry) : null;
  return unionBox((n.children ?? []).map(nodeBox));
}

function mapNode(n: Node, m: Matrix): Node {
  if (isIdentity(m)) return n;
  return {
    ...n,
    ...(n.geometry ? { geometry: transform(n.geometry, m) } : {}),
    ...(n.text ? { text: moveGlyphs(n.text, (g) => transform(g, m)) } : {}),
    ...(n.children ? { children: n.children.map((c) => mapNode(c, m)) } : {}),
    ...(n.clip ? { clip: mapNode(n.clip, m) } : {}),
  };
}

/** The layer's own scale → rotate → move, about the center of what it draws. */
function ownMatrix(l: Layer, box: Box | null): Matrix {
  if (l.scale == null && !l.rotate && !l.move) return IDENTITY;
  const c: Vec2 = box ? center(box) : [0, 0];
  const [sx, sy] = Array.isArray(l.scale) ? l.scale : [l.scale ?? 1, l.scale ?? 1];
  let m = about(mul(rotateM(l.rotate ?? 0), scaleM(sx, sy)), c);
  if (l.move) m = mul(translate(l.move[0], l.move[1]), m);
  return m;
}

function shapeGeometry(l: Layer): Geometry {
  switch (l.type) {
    case "rect": return rect(l.at, l.size, l.radius ?? 0);
    case "ellipse": return Array.isArray(l.radius) ? ellipse(l.center, l.radius[0], l.radius[1]) : ellipse(l.center, l.radius, l.radius);
    case "polygon": return polygon(radialPoints(l.center, [l.radius], l.sides));
    case "star": return polygon(radialPoints(l.center, [l.radius, l.inner], l.points));
    case "line": return line(l.from, l.to);
    case "path": return parsePath(l.d);
    default: return [];
  }
}

function instanceMatrix(l: Layer, i: number): Matrix {
  if (l.type !== "repeat") return IDENTITY;
  if (l.linear) return translate(l.linear.step[0] * i, l.linear.step[1] * i);
  if (l.grid) {
    const nx = l.grid.count[0];
    return translate(l.grid.step[0] * (i % nx), l.grid.step[1] * Math.floor(i / nx));
  }
  if (l.radial) {
    const sweep = l.radial.angle ?? 360;
    const n = l.radial.count;
    const step = Math.abs(sweep) >= 360 ? sweep / n : n > 1 ? sweep / (n - 1) : 0;
    return about(rotateM(step * i), l.radial.center);
  }
  return IDENTITY;
}

// ---------- facts ----------

export interface LayerFacts {
  kind: "artboard" | "layer";
  id: string;
  type: string;
  artboard: string;
  bounds: Box | null;
  hidden?: boolean;
  /** The group or repeat this layer draws through. */
  in?: string;
  contains?: string[];
  instances?: { n: number; bounds: Box | null }[];
  anchors?: Anchor[];
  area?: number;
  text?: { font: string; lines: { text: string; width: number; baseline: number }[]; ascent: number; descent: number; missing?: string[]; error?: string };
  glyphs?: { n: number; chars: string; line: number; bounds: Box | null }[];
}

export interface Rendered {
  artboards: { id: string; name?: string; size: Vec2; svg: string }[];
  facts: Record<string, LayerFacts>;
  warnings: string[];
}

const round = (v: number) => Math.round(v * 100) / 100;
export const roundBox = (b: Box | null) => (b ? { x: round(b.x), y: round(b.y), w: round(b.w), h: round(b.h) } : null);
const roundPt = (p?: Vec2) => (p ? ([round(p[0]), round(p[1])] as Vec2) : undefined);

// ---------- SVG ----------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const num = (v: number) => String(round(v));

class Svg {
  defs: string[] = [];
  private n = 0;
  private doc: VectorDoc;
  private prefix: string;
  constructor(doc: VectorDoc, prefix: string) {
    this.doc = doc;
    this.prefix = prefix;
  }
  id(kind: string) {
    return `${this.prefix}-${kind}${++this.n}`;
  }
  color(c: string) {
    return esc(this.doc.swatches?.[c] ?? c);
  }
  paint(p: Paint, box: Box | null): string {
    if (typeof p === "string") return this.color(p);
    const g = p as Gradient;
    const b = box ?? { x: 0, y: 0, w: 1, h: 1 };
    const spec = (g.linear ?? g.radial)!;
    const stops = spec.stops.map(([c, o]) => `<stop offset="${num(o)}" stop-color="${this.color(c)}"/>`).join("");
    const id = this.id("g");
    if (g.linear) {
      const a = ((g.linear.angle ?? 0) * Math.PI) / 180, dx = Math.cos(a), dy = Math.sin(a);
      const half = (Math.abs(b.w * dx) + Math.abs(b.h * dy)) / 2;
      const [cx, cy] = center(b);
      this.defs.push(
        `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${num(cx - dx * half)}" y1="${num(cy - dy * half)}" x2="${num(cx + dx * half)}" y2="${num(cy + dy * half)}">${stops}</linearGradient>`,
      );
    } else {
      const r = g.radial!, [fx, fy] = r.center ?? [0.5, 0.5];
      this.defs.push(
        `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${num(b.x + fx * b.w)}" cy="${num(b.y + fy * b.h)}" r="${num((r.radius ?? 0.5) * Math.max(b.w, b.h))}">${stops}</radialGradient>`,
      );
    }
    return `url(#${id})`;
  }
}

function paintAttrs(svg: Svg, l: Layer, box: Box | null, fillOverride?: Paint): string {
  const a: string[] = [];
  const defaultFill = l.type === "line" || (l.type === "path" && l.stroke) ? null : "#000";
  const fill = fillOverride ?? (l.fill === undefined ? defaultFill : l.fill);
  a.push(`fill="${fill == null ? "none" : svg.paint(fill, box)}"`);
  if (l.type === "path" && l.fillRule === "evenodd") a.push(`fill-rule="evenodd"`);
  const s = l.stroke as Stroke | null | undefined;
  if (s) {
    a.push(`stroke="${svg.paint(s.color, box)}"`, `stroke-width="${num(s.width ?? 1)}"`);
    if (s.cap) a.push(`stroke-linecap="${s.cap}"`);
    if (s.join) a.push(`stroke-linejoin="${s.join}"`);
    if (s.dash?.length) a.push(`stroke-dasharray="${s.dash.map(num).join(" ")}"`);
  }
  return a.join(" ");
}

function effectAttrs(svg: Svg, l: Layer): string {
  const a: string[] = [];
  if (l.opacity != null && l.opacity < 1) a.push(`opacity="${num(l.opacity)}"`);
  if (l.blend && l.blend !== "normal") a.push(`style="mix-blend-mode:${l.blend}"`);
  if (l.shadow || l.blur) {
    const id = svg.id("f");
    const parts: string[] = [];
    if (l.blur) parts.push(`<feGaussianBlur in="SourceGraphic" stdDeviation="${num(l.blur / 2)}" result="b"/>`);
    if (l.shadow) {
      const s = l.shadow;
      parts.push(`<feDropShadow in="${l.blur ? "b" : "SourceGraphic"}" dx="${num(s.x ?? 0)}" dy="${num(s.y ?? 4)}" stdDeviation="${num((s.blur ?? 8) / 2)}" flood-color="${svg.color(s.color ?? "rgba(0,0,0,0.35)")}"/>`);
    }
    svg.defs.push(`<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%" color-interpolation-filters="sRGB">${parts.join("")}</filter>`);
    a.push(`filter="url(#${id})"`);
  }
  return a.join(" ");
}

function emit(svg: Svg, n: Node): string {
  const l = n.layer;
  if (l.hidden && n.ref === l.id) return "";
  const fx = effectAttrs(svg, l);
  const ref = `data-ref="${esc(n.ref)}"`;
  if (n.geometry) return `<path ${ref} d="${toD(n.geometry)}" ${paintAttrs(svg, l, bounds(n.geometry))}${fx ? " " + fx : ""}/>`;
  if (n.text) {
    const box = n.text.box;
    const glyphs = n.text.glyphs
      .filter((g) => !g.override?.hidden)
      .map((g) => `<path data-ref="${esc(`${n.ref}.glyph:${g.n}`)}" d="${toD(g.geometry)}"${g.override?.fill ? ` fill="${svg.paint(g.override.fill, g.box)}"` : ""}/>`)
      .join("");
    return `<g ${ref} ${paintAttrs(svg, l, box)}${fx ? " " + fx : ""}>${glyphs}</g>`;
  }
  let clip = "";
  if (n.clip?.geometry) {
    const id = svg.id("c");
    svg.defs.push(`<clipPath id="${id}"><path d="${toD(n.clip.geometry)}"${n.clip.layer.type === "path" && n.clip.layer.fillRule === "evenodd" ? ' clip-rule="evenodd"' : ""}/></clipPath>`);
    clip = ` clip-path="url(#${id})"`;
  }
  const inner = (n.children ?? []).map((c) => emit(svg, c)).join("");
  return `<g ${ref}${clip}${fx ? " " + fx : ""}>${inner}</g>`;
}

// ---------- render ----------

export function render(doc: VectorDoc, fonts: FontSet): Rendered {
  const facts: Record<string, LayerFacts> = {};
  const warnings: string[] = [];
  const artboards: Rendered["artboards"] = [];

  doc.artboards.forEach((ab: Artboard, ai) => {
    const built = new Map<string, Node>();
    const consumed = new Map<string, string>();
    for (const l of ab.layers) {
      let node: Node;
      if (l.type === "text") {
        const t = setText(doc, l, fonts);
        if (t.error) warnings.push(`${l.id}: ${t.error}`);
        if (t.missing.length) warnings.push(`${l.id}: ${t.font.family} has no glyph for ${t.missing.map((c) => JSON.stringify(c)).join(", ")}`);
        node = { layer: l, ref: l.id, text: t };
      } else if (l.type === "group") {
        const kids = l.of.map((id) => built.get(id)!).filter(Boolean);
        const clip = l.clip ? kids.find((k) => k.layer.id === l.clip) : undefined;
        if (clip && !clip.geometry) warnings.push(`${l.id}: clip "${l.clip}" must be a shape or path; it was ignored`);
        node = { layer: l, ref: l.id, children: kids.filter((k) => k !== clip), ...(clip?.geometry ? { clip } : {}) };
      } else if (l.type === "repeat") {
        const src = built.get(l.of)!;
        node = {
          layer: l,
          ref: l.id,
          children: Array.from({ length: instanceCount(l) }, (_, i) => ({
            layer: { ...l, id: l.id, hidden: false, opacity: undefined, blend: undefined, shadow: undefined, blur: undefined, scale: undefined, rotate: undefined, move: undefined } as Layer,
            ref: `${l.id}:${i + 1}`,
            children: [mapNode(src, instanceMatrix(l, i))],
          })),
        };
      } else {
        node = { layer: l, ref: l.id, geometry: shapeGeometry(l) };
      }
      node = mapNode(node, ownMatrix(l, nodeBox({ ...node, layer: { ...l, hidden: false } as Layer })));
      for (const k of childrenOf(l)) consumed.set(k, l.id);
      built.set(l.id, node);
    }

    // facts, walking from the top-level layers down so nested layers report where they're drawn
    const record = (n: Node, parent?: string) => {
      const l = n.layer;
      if (facts[l.id]) return;
      const f: LayerFacts = { kind: "layer", id: l.id, type: l.type, artboard: ab.id, bounds: roundBox(nodeBox({ ...n, layer: { ...l, hidden: false } as Layer })) };
      if (l.hidden) f.hidden = true;
      if (parent) f.in = parent;
      if (n.geometry) {
        f.anchors = anchors(n.geometry).map((a) => ({ ...a, at: roundPt(a.at)!, in: roundPt(a.in), out: roundPt(a.out) }));
        if (n.geometry.some((s) => s.closed)) f.area = round(Math.abs(area(n.geometry)));
      }
      if (n.text) {
        const t = n.text;
        f.text = {
          font: `${t.font.family} ${t.font.weight}${t.font.style === "italic" ? " italic" : ""}`,
          lines: t.lines.map((x) => ({ text: x.text, width: round(x.width), baseline: round(x.baseline) })),
          ascent: round(t.ascent),
          descent: round(t.descent),
          ...(t.missing.length ? { missing: t.missing } : {}),
          ...(t.error ? { error: t.error } : {}),
        };
        f.glyphs = t.glyphs.map((g) => ({ n: g.n, chars: g.chars, line: g.line, bounds: roundBox(g.box) }));
      }
      if (l.type === "group" || l.type === "repeat") f.contains = childrenOf(l);
      if (l.type === "repeat") f.instances = (n.children ?? []).map((c, i) => ({ n: i + 1, bounds: roundBox(nodeBox(c)) }));
      facts[l.id] = f;
      if (l.type === "repeat") {
        const first = n.children?.[0]?.children?.[0];
        if (first) record(first, l.id);
      } else {
        for (const c of n.children ?? []) record(c, l.id);
        if (n.clip) record(n.clip, l.id);
      }
    };
    const top = ab.layers.filter((l) => !consumed.has(l.id)).map((l) => built.get(l.id)!);
    for (const n of top) record(n);

    const svg = new Svg(doc, `a${ai}`);
    const body = top.map((n) => emit(svg, n)).join("");
    const [w, h] = ab.size;
    const bg = ab.background ? `<rect width="${num(w)}" height="${num(h)}" fill="${svg.color(ab.background)}"/>` : "";
    artboards.push({
      id: ab.id,
      ...(ab.name ? { name: ab.name } : {}),
      size: ab.size,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${num(w)} ${num(h)}" width="${num(w)}" height="${num(h)}" data-ref="${esc(ab.id)}">${svg.defs.length ? `<defs>${svg.defs.join("")}</defs>` : ""}${bg}${body}</svg>`,
    });
    facts[ab.id] = {
      kind: "artboard",
      id: ab.id,
      type: "artboard",
      artboard: ab.id,
      bounds: { x: 0, y: 0, w, h },
      contains: top.map((n) => n.layer.id),
    };
    for (const n of top) {
      const b = nodeBox(n);
      if (b && (b.x + b.w < 0 || b.y + b.h < 0 || b.x > w || b.y > h)) warnings.push(`${n.layer.id}: drawn entirely outside artboard "${ab.id}"`);
    }
  });
  return { artboards, facts, warnings };
}
