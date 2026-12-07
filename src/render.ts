// The doc as SVG, plus measured facts for every ref. Pure and synchronous once fonts are loaded,
// so the Worker (MCP, the viewer's API) and any future client build the same thing.

import type { Artboard, AssetSet, Gradient, Layer, Paint, Stroke, Vec2, VectorDoc } from "./schema.ts";
import { SYMBOL_DEPTH, childrenOf } from "./schema.ts";
import { type Anchor, type Box, type Matrix, IDENTITY, about, anchors, area, bounds, center, isIdentity, mul, rotateM, scaleM, toD, translate } from "./geometry.ts";
import type { FontSet } from "./text.ts";
import { kindOf } from "./layers/index.ts";
import { type BuildCtx, type Node, mapNode, nodeBox } from "./layers/kind.ts";

// ---------- the built tree ----------

/** The layer's own scale → rotate → move, about the center of what it draws (or its frame). */
function ownMatrix(l: Layer, box: Box | null): Matrix {
  if (l.scale == null && !l.rotate && !l.move) return IDENTITY;
  const c: Vec2 = box ? center(box) : [0, 0];
  const [sx, sy] = Array.isArray(l.scale) ? l.scale : [l.scale ?? 1, l.scale ?? 1];
  let m = about(mul(rotateM(l.rotate ?? 0), scaleM(sx, sy)), c);
  if (l.move) m = mul(translate(l.move[0], l.move[1]), m);
  return m;
}

/** Builds a layer list in order (compound layers take earlier ones). Ids get `prefix` (a placed symbol's "<use>/"). */
function buildList(base: Omit<BuildCtx, "built" | "buildLayers">, layers: Layer[], prefix: string): { built: Map<string, Node>; consumed: Map<string, string>; top: Node[] } {
  const built = new Map<string, Node>();
  const consumed = new Map<string, string>();
  const ctx: BuildCtx = {
    ...base,
    built,
    buildLayers: (inner, p) => {
      if (p.split("/").length > SYMBOL_DEPTH + 1) {
        base.warn(`${p.slice(0, -1)}: symbols nest too deep; not drawn`);
        return [];
      }
      return buildList(base, inner, p).top;
    },
  };
  for (const raw of layers) {
    const l = prefix ? withPrefix(raw, prefix) : raw;
    let node = kindOf(l).build(l, ctx);
    node = mapNode({ ...node, frame: undefined }, ownMatrix(l, node.frame ?? nodeBox({ ...node, layer: { ...l, hidden: false } as Layer })));
    for (const k of childrenOf(l)) consumed.set(k, l.id);
    built.set(l.id, node);
  }
  const top = layers.map((x) => prefix + x.id).filter((id) => !consumed.has(id)).map((id) => built.get(id)!);
  return { built, consumed, top };
}

/** A symbol's layer as placed: its id and the ids it draws through it, prefixed. */
function withPrefix(l: Layer, prefix: string): Layer {
  const out = { ...l, id: prefix + l.id } as Layer;
  const kind = kindOf(out);
  for (const k of childrenOf(l)) kind.rename?.(out, k, prefix + k);
  return out;
}

/** Each artboard's top-level nodes, in artboard coordinates (for render and PDF export). */
export function buildArtboard(doc: VectorDoc, fonts: FontSet, assets: AssetSet, ab: Artboard, warn: (m: string) => void) {
  return buildList({ doc, fonts, assets, artboard: ab, warn }, ab.layers, "");
}

/** What fills a node's layer: its fill, or its kind's default. */
export function fillOf(l: Layer): Paint | null {
  const kind = kindOf(l);
  return l.fill === undefined ? (kind.defaultFill ? kind.defaultFill(l) : "#000") : l.fill;
}

/** Where a gradient runs, in user space, for a paint box (SVG and PDF draw it the same way). */
export function gradientGeom(g: Gradient, box: Box | null): { linear: [number, number, number, number] } | { radial: [number, number, number] } {
  const b = box ?? { x: 0, y: 0, w: 1, h: 1 };
  if (g.linear) {
    const a = ((g.linear.angle ?? 0) * Math.PI) / 180, dx = Math.cos(a), dy = Math.sin(a);
    const half = (Math.abs(b.w * dx) + Math.abs(b.h * dy)) / 2;
    const [cx, cy] = center(b);
    return { linear: [cx - dx * half, cy - dy * half, cx + dx * half, cy + dy * half] };
  }
  const r = g.radial!, [fx, fy] = r.center ?? [0.5, 0.5];
  return { radial: [b.x + fx * b.w, b.y + fy * b.h, (r.radius ?? 0.5) * Math.max(b.w, b.h)] };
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
  /** baseline is null for type on a path; the rest (overflow, axes, features, box, path) comes from src/text.ts. */
  text?: { font: string; lines: { text: string; width: number; baseline: number }[]; ascent: number; descent: number; missing?: string[]; error?: string; [more: string]: unknown };
  glyphs?: { n: number; chars: string; line: number; bounds: Box | null }[];
  /** A use: the symbol it places. */
  symbol?: string;
  image?: { src: string; fit: string; missing?: boolean };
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
    const spec = (g.linear ?? g.radial)!;
    const stops = spec.stops.map(([c, o]) => `<stop offset="${num(o)}" stop-color="${this.color(c)}"/>`).join("");
    const id = this.id("g");
    const geo = gradientGeom(g, box);
    if ("linear" in geo) {
      const [x1, y1, x2, y2] = geo.linear;
      this.defs.push(`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${num(x1)}" y1="${num(y1)}" x2="${num(x2)}" y2="${num(y2)}">${stops}</linearGradient>`);
    } else {
      const [cx, cy, r] = geo.radial;
      this.defs.push(`<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${num(cx)}" cy="${num(cy)}" r="${num(r)}">${stops}</radialGradient>`);
    }
    return `url(#${id})`;
  }
}

function paintAttrs(svg: Svg, n: Node, box: Box | null): string {
  const l = n.layer;
  const a: string[] = [];
  const fill = fillOf(l);
  a.push(`fill="${fill == null ? "none" : svg.paint(fill, box)}"`);
  if (n.fillRule === "evenodd") a.push(`fill-rule="evenodd"`);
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
  if (n.geometry) return `<path ${ref} d="${toD(n.geometry)}" ${paintAttrs(svg, n, bounds(n.geometry))}${fx ? " " + fx : ""}/>`;
  if (n.text) {
    const box = n.text.box;
    const glyphs = n.text.glyphs
      .filter((g) => !g.override?.hidden)
      .map((g) => `<path data-ref="${esc(`${n.ref}.glyph:${g.n}`)}" d="${toD(g.geometry)}"${g.override?.fill ? ` fill="${svg.paint(g.override.fill, g.box)}"` : ""}/>`)
      .join("");
    return `<g ${ref} ${paintAttrs(svg, n, box)}${fx ? " " + fx : ""}>${glyphs}</g>`;
  }
  if (n.image) return emitImage(svg, n, ref, fx);
  let clip = "";
  if (n.clip?.geometry) {
    const id = svg.id("c");
    svg.defs.push(`<clipPath id="${id}"><path d="${toD(n.clip.geometry)}"${n.clip.fillRule === "evenodd" ? ' clip-rule="evenodd"' : ""}/></clipPath>`);
    clip = ` clip-path="url(#${id})"`;
  }
  const inner = (n.children ?? []).map((c) => emit(svg, c)).join("");
  return `<g ${ref}${clip}${fx ? " " + fx : ""}>${inner}</g>`;
}

const mnum = (v: number) => String(Math.round(v * 1e6) / 1e6);
const rectAttrs = (b: Box) => `x="${num(b.x)}" y="${num(b.y)}" width="${num(b.w)}" height="${num(b.h)}"`;

/** An image as <image href="asset:<src>">; the Worker swaps the href for a URL (viewer) or a data URI (exports). */
function emitImage(svg: Svg, n: Node, ref: string, fx: string): string {
  const im = n.image!;
  const t = isIdentity(im.m) ? "" : ` transform="matrix(${im.m.map(mnum).join(" ")})"`;
  const head = `<g ${ref}${t}${fx ? " " + fx : ""}>`;
  if (!im.place) {
    const f = im.frame;
    return `${head}<rect ${rectAttrs(f)} fill="#e4e4e4"/><path d="M${num(f.x)} ${num(f.y)}L${num(f.x + f.w)} ${num(f.y + f.h)}M${num(f.x + f.w)} ${num(f.y)}L${num(f.x)} ${num(f.y + f.h)}" stroke="#a0a0a0" fill="none"/></g>`;
  }
  const p = im.place, c = im.clip;
  const img = `<image href="asset:${im.src}" ${rectAttrs(p)} preserveAspectRatio="none"/>`;
  const exact = Math.abs(p.x - c.x) < 1e-6 && Math.abs(p.y - c.y) < 1e-6 && Math.abs(p.w - c.w) < 1e-6 && Math.abs(p.h - c.h) < 1e-6;
  if (exact) return `${head}${img}</g>`;
  const id = svg.id("c");
  svg.defs.push(`<clipPath id="${id}"><rect ${rectAttrs(c)}/></clipPath>`);
  return `${head}<g clip-path="url(#${id})">${img}</g></g>`;
}

// ---------- render ----------

export function render(doc: VectorDoc, fonts: FontSet, assets: AssetSet = new Map()): Rendered {
  const facts: Record<string, LayerFacts> = {};
  const warnings: string[] = [];
  const artboards: Rendered["artboards"] = [];

  doc.artboards.forEach((ab: Artboard, ai) => {
    const { top } = buildArtboard(doc, fonts, assets, ab, (m: string) => warnings.push(m));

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
          font: t.label,
          lines: t.lines.map((x) => ({ text: x.text, width: round(x.width), baseline: round(x.baseline) })),
          ascent: round(t.ascent),
          descent: round(t.descent),
          ...(t.missing.length ? { missing: t.missing } : {}),
          ...(t.error ? { error: t.error } : {}),
          ...t.facts,
        };
        f.glyphs = t.glyphs.map((g) => ({ n: g.n, chars: g.chars, line: g.line, bounds: roundBox(g.box) }));
      }
      const kind = kindOf(l);
      if (kind.children && childrenOf(l).length) f.contains = childrenOf(l);
      else if (n.children && !kind.instances) f.contains = n.children.map((c) => c.layer.id);
      if (kind.facts) Object.assign(f, kind.facts(l, n));
      if (kind.instances) f.instances = (n.children ?? []).map((c, i) => ({ n: i + 1, bounds: roundBox(nodeBox(c)) }));
      facts[l.id] = f;
      if (kind.instances) {
        // instances share one source layer: report it once, where instance 1 draws it
        const first = n.children?.[0]?.children?.[0];
        if (first) record(first, l.id);
      } else {
        for (const c of n.children ?? []) record(c, l.id);
        if (n.clip) record(n.clip, l.id);
      }
    };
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
