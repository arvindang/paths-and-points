// Text layers: shaped from font outlines by src/text.ts, drawn as one path per glyph. Point type
// (at), area type (box) or type on a path (on: an earlier shape or path, taken as the guide).

import { type FontSpec, type LayerBase, type Paint, type Vec2, LIMITS, isNum, isVec } from "../base.ts";
import { setText } from "../text.ts";
import type { LayerKind } from "./kind.ts";

export interface GlyphOverride { move?: Vec2; rotate?: number; scale?: number; fill?: Paint; hidden?: boolean }
export interface TextLayer extends LayerBase {
  type: "text";
  text: string;
  /** Baseline of the first line: x is the alignment edge (start, center or end). With box: the box's top-left. */
  at: Vec2;
  font: string | FontSpec;
  size: number;
  /** 1/1000 em, like Illustrator's tracking. */
  tracking?: number;
  /** Baseline to baseline, px. Default 1.2 × size. */
  leading?: number;
  align?: "start" | "center" | "end" | "justify";
  kerning?: boolean;
  /** OpenType features by tag: {liga: false, dlig: true, ss01: true, tnum: true}. */
  features?: Record<string, boolean>;
  /** Area type: [width, height]; lines wrap to width, lines past height are overset (not drawn). */
  box?: Vec2;
  /** Type on a path: an earlier shape or path layer of the artboard, used as the guide (not drawn itself). */
  on?: string;
  /** px along the guide where the text starts (start), centers (center) or ends (end). */
  offset?: number;
  /** left: glyphs stand on the left of the guide's direction (on top of a left-to-right path); right flips them. */
  side?: "left" | "right";
  /** Per glyph, keyed by glyph number (see doc). */
  glyphs?: Record<string, GlyphOverride>;
}

const ALIGNS = ["start", "center", "end", "justify"];

export const textKind: LayerKind<TextLayer> = {
  type: "text",
  doc: '- text {text ("\\n" breaks lines), at:[x,y] (first baseline; x is the align edge), font: name | {family, weight?, style?, axes?:{wght?, wdth?, opsz?, slnt?, GRAD?, …}}, size, tracking? (1/1000 em), leading? (px), align?: start|center|end|justify, kerning? (default true), features?: {liga?, dlig?, calt?, ss01?, tnum?, onum?, smcp?, …: true|false}, box?:[w,h] (area type: at is the box\'s top-left; lines wrap to w; lines below h are overset: not drawn, reported in facts.text.overflow), on?: id (type on a path: an earlier shape or path layer is the guide and isn\'t drawn; glyphs turn with it), offset? (px along the guide; default 0, or its middle/end for align center/end; justify spreads glyphs over it), side?: left|right (right flips to the other side), glyphs?: {"<n>": {move?, rotate?, scale?, fill?, hidden?}}}. Real OpenType shaping: kerning, ligatures and contextual alternates on by default (tracking ≠ 0 turns liga off unless features.liga is set); facts.text.features lists what the font has. axes uses the family\'s variable font (find_fonts lists axes and ranges): weight sets wght unless axes.wght does, and opsz follows size unless set. Glyph numbers count visible characters (whitespace skipped): glyph n is the glyph that starts at the nth visible character, so a ligature is one glyph whose chars are several characters, numbered by its first ("office" with an ffi ligature: o 1, ffi 2, c 5, e 6). Drawn as outlines.',
  keys: ["text", "font", "family", "weight", "style", "axes", "tracking", "leading", "align", "kerning", "features", "box", "on", "offset", "side", "glyphs"],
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
    if (l.align != null && !ALIGNS.includes(l.align)) c.issue("align", "bad_param", `${label}: align must be start, center, end or justify`);
    if (l.features != null) {
      if (typeof l.features !== "object" || Array.isArray(l.features)) c.issue("features", "bad_param", `${label}: features must be {tag: true|false}, e.g. {"liga": false, "ss01": true}`);
      else for (const [tag, v] of Object.entries(l.features)) {
        if (!/^[A-Za-z0-9]{4}$/.test(tag)) c.issue(`features.${tag}`, "bad_param", `${label}: feature tags are 4 characters (liga, dlig, ss01, tnum, …), got "${tag}"`);
        else if (typeof v !== "boolean") c.issue(`features.${tag}`, "bad_param", `${label}: feature ${tag} must be true or false`);
      }
    }
    if (l.box != null && !(isVec(l.box) && l.box[0] > 0 && l.box[1] > 0)) c.issue("box", "bad_param", `${label}: box must be [width, height], both > 0`);
    if (l.on != null) {
      if (typeof l.on !== "string") c.issue("on", "bad_param", `${label}: on must be the id of an earlier shape or path layer`);
      else c.take(() => "on", [l.on]);
      if (l.box != null) c.issue("box", "bad_param", `${label}: box (area type) and on (type on a path) can't be combined`);
    }
    if (l.offset != null && !isNum(l.offset)) c.issue("offset", "bad_param", `${label}: offset must be px along the guide`);
    if (l.side != null && l.side !== "left" && l.side !== "right") c.issue("side", "bad_param", `${label}: side must be left or right`);
    if ((l.offset != null || l.side != null) && l.on == null) c.issue(l.offset != null ? "offset" : "side", "bad_param", `${label}: offset and side are for type on a path; set on: <path id>`);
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
    const guide = l.on ? c.built.get(l.on) : undefined;
    if (guide && !guide.geometry) c.warn(`${l.id}: on "${l.on}" must be a shape or path; drew point text`);
    const t = setText(c.doc, l, c.fonts, guide?.geometry);
    if (t.error) c.warn(`${l.id}: ${t.error}`);
    if (t.missing.length) c.warn(`${l.id}: ${t.font.family} has no glyph for ${t.missing.map((x) => JSON.stringify(x)).join(", ")}`);
    for (const n of t.notes) c.warn(`${l.id}: ${n}`);
    // the guide rides along as a child: reported (in: this layer) but not drawn
    return { layer: l, ref: l.id, text: t, ...(guide ? { children: [guide] } : {}) };
  },
  children: (l) => (typeof l.on === "string" ? [l.on] : []),
  rename(l, from, to) {
    if (l.on !== from) return false;
    l.on = to;
    return true;
  },
};
