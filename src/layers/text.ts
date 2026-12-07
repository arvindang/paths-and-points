// Text layers: set from font outlines by src/text.ts, drawn as one path per glyph.

import { type FontSpec, type LayerBase, type Paint, type Vec2, LIMITS, isNum, isVec } from "../base.ts";
import { setText } from "../text.ts";
import type { LayerKind } from "./kind.ts";

export interface GlyphOverride { move?: Vec2; rotate?: number; scale?: number; fill?: Paint; hidden?: boolean }
export interface TextLayer extends LayerBase {
  type: "text";
  text: string;
  /** Baseline of the first line: x is the alignment edge (start, center or end). */
  at: Vec2;
  font: string | FontSpec;
  size: number;
  /** 1/1000 em, like Illustrator's tracking. */
  tracking?: number;
  /** Baseline to baseline, px. Default 1.2 × size. */
  leading?: number;
  align?: "start" | "center" | "end";
  kerning?: boolean;
  /** Per glyph, keyed by glyph number (1-based, whitespace skipped). */
  glyphs?: Record<string, GlyphOverride>;
}

export const textKind: LayerKind<TextLayer> = {
  type: "text",
  doc: '- text {text ("\\n" breaks lines), at:[x,y] (first baseline; x is the align edge), font: name | {family, weight?, style?}, size, tracking? (1/1000 em), leading? (px), align?: start|center|end, kerning? (default true), glyphs?: {"<n>": {move?, rotate?, scale?, fill?, hidden?}}}. Text is set from the font\'s outlines (Google Fonts families, static weights; kerning, no ligatures) and drawn as paths, one glyph per character.',
  keys: ["text", "font", "family", "weight", "style", "tracking", "leading", "align", "kerning", "glyphs"],
  parts: ["glyph"],
  validate(l, c) {
    const { label } = c;
    if (typeof l.text !== "string" || !l.text.length) c.issue("text", "bad_param", `${label}: text must be a non-empty string`);
    else if (l.text.length > LIMITS.textChars) c.issue("text", "too_big", `${label}: at most ${LIMITS.textChars} characters`);
    c.vec("at", l.at);
    c.pos("size", l.size);
    c.font("font", l.font);
    if (l.tracking != null && !isNum(l.tracking)) c.issue("tracking", "bad_param", `${label}: tracking must be a number (1/1000 em)`);
    if (l.leading != null) c.pos("leading", l.leading);
    if (l.align != null && !["start", "center", "end"].includes(l.align)) c.issue("align", "bad_param", `${label}: align must be start, center or end`);
    if (l.glyphs == null) return;
    if (typeof l.glyphs !== "object" || Array.isArray(l.glyphs)) return c.issue("glyphs", "bad_param", `${label}: glyphs must be {"<n>": {…}}`);
    for (const [k, g] of Object.entries(l.glyphs)) {
      const gk = `glyphs.${k}`;
      if (!/^[1-9][0-9]{0,4}$/.test(k)) c.issue(gk, "bad_param", `${label}: glyph keys are glyph numbers from 1 ("3"), got "${k}"`);
      if (!g || typeof g !== "object") { c.issue(gk, "bad_param", `${label}: glyph ${k} must be {move?, rotate?, scale?, fill?, hidden?}`); continue; }
      if (g.move != null && !isVec(g.move)) c.issue(`${gk}.move`, "bad_param", `${label}: glyph ${k} move must be [dx, dy]`);
      if (g.rotate != null && !isNum(g.rotate)) c.issue(`${gk}.rotate`, "bad_param", `${label}: glyph ${k} rotate must be degrees`);
      if (g.scale != null && !(isNum(g.scale) && g.scale > 0)) c.issue(`${gk}.scale`, "bad_param", `${label}: glyph ${k} scale must be > 0`);
      if (g.fill != null) c.paint(`${gk}.fill`, g.fill, `${label} glyph ${k}`);
    }
  },
  build(l, c) {
    const t = setText(c.doc, l, c.fonts);
    if (t.error) c.warn(`${l.id}: ${t.error}`);
    if (t.missing.length) c.warn(`${l.id}: ${t.font.family} has no glyph for ${t.missing.map((x) => JSON.stringify(x)).join(", ")}`);
    return { layer: l, ref: l.id, text: t };
  },
};
