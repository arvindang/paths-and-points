// Type setting: text layers become glyph outlines, using fonts the caller has already loaded.
// Environment-neutral (opentype.js is pure JS); loading fonts is the caller's job (src/fonts.ts).

import type { FontSpec, GlyphOverride, TextLayer, Vec2, VectorDoc } from "./schema.ts";
import { type Box, type Geometry, about, bounds, center, fromCommands, mul, rotateM, scaleM, transform, translate, unionBox } from "./geometry.ts";

/** The slice of an opentype.js Font this file uses. */
export interface OtGlyph {
  index: number;
  unicode?: number;
  advanceWidth?: number;
  getPath(x: number, y: number, fontSize: number): { commands: { type: string; x?: number; y?: number; x1?: number; y1?: number; x2?: number; y2?: number }[] };
}
export interface OtFont {
  unitsPerEm: number;
  ascender: number;
  descender: number;
  charToGlyph(c: string): OtGlyph;
  getKerningValue(left: OtGlyph, right: OtGlyph): number;
}

export interface ResolvedFont { family: string; weight: number; style: "normal" | "italic" }
export const fontKey = (f: ResolvedFont) => `${f.family}|${f.weight}|${f.style}`;

export function resolveFont(doc: VectorDoc, f: string | FontSpec): ResolvedFont {
  const spec = typeof f === "string" ? doc.fonts?.[f] : f;
  return { family: spec?.family ?? "Inter", weight: spec?.weight ?? 400, style: spec?.style ?? "normal" };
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

/** Loaded fonts by fontKey; a string is why that font couldn't load. */
export type FontSet = Map<string, OtFont | string>;

export interface SetGlyph {
  /** 1-based, whitespace skipped. */
  n: number;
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
  ascent: number;
  descent: number;
  missing: string[];
  error?: string;
}

/** Lay out a text layer in artboard coordinates (before the layer's own transform). */
export function setText(doc: VectorDoc, l: TextLayer, fonts: FontSet): SetText {
  const font = resolveFont(doc, l.font);
  const ot = fonts.get(fontKey(font));
  const empty: SetText = { glyphs: [], lines: [], box: null, font, ascent: 0, descent: 0, missing: [] };
  if (!ot || typeof ot === "string") return { ...empty, error: typeof ot === "string" ? ot : `font ${font.family} ${font.weight} ${font.style} isn't loaded` };
  const size = l.size, k = size / ot.unitsPerEm;
  const track = ((l.tracking ?? 0) / 1000) * size;
  const leading = l.leading ?? size * 1.2;
  const kerning = l.kerning !== false;
  const align = l.align ?? "start";
  const out: SetGlyph[] = [];
  const lines: SetText["lines"] = [];
  const missing = new Set<string>();
  let n = 0;
  l.text.split("\n").forEach((text, li) => {
    // one glyph per character, no ligatures: glyph n stays the nth visible character, and
    // opentype.js's GSUB support throws on lookups it doesn't know
    const chars = [...text];
    const glyphs = chars.map((c) => ot.charToGlyph(c));
    const xs: number[] = [];
    let x = 0;
    glyphs.forEach((g, i) => {
      if (i > 0 && kerning) x += ot.getKerningValue(glyphs[i - 1], g) * k;
      xs.push(x);
      x += (g.advanceWidth ?? 0) * k + (i < glyphs.length - 1 ? track : 0);
    });
    const width = x;
    const baseline = l.at[1] + li * leading;
    const x0 = l.at[0] - (align === "center" ? width / 2 : align === "end" ? width : 0);
    lines.push({ text, width, baseline });
    glyphs.forEach((g, i) => {
      const ch = chars[i];
      if (g.index === 0 && ch.trim()) missing.add(ch);
      const geometry = fromCommands(g.getPath(x0 + xs[i], baseline, size).commands);
      if (!geometry.length) return; // whitespace
      n++;
      out.push({ n, chars: ch, line: li + 1, geometry, box: bounds(geometry), override: l.glyphs?.[String(n)] });
    });
  });
  // per-glyph adjustments, about each glyph's own center
  for (const g of out) {
    const o = g.override;
    if (!o || !g.box) continue;
    let m = scaleM(o.scale ?? 1, o.scale ?? 1);
    if (o.rotate) m = mul(rotateM(o.rotate), m);
    m = about(m, center(g.box));
    if (o.move) m = mul(translate(o.move[0], o.move[1]), m);
    g.geometry = transform(g.geometry, m);
    g.box = bounds(g.geometry);
  }
  return {
    glyphs: out,
    lines,
    box: unionBox(out.filter((g) => !g.override?.hidden).map((g) => g.box)),
    font,
    ascent: ot.ascender * k,
    descent: -ot.descender * k,
    missing: [...missing],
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
