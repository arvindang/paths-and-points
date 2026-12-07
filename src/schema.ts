// Paths & Points document: types, ref grammar and validation. Layer types live in src/layers/.
// Environment-neutral: no DOM, no node APIs, no WASM.

import { type Add, type FontSpec, type Issue, type Part, type Vec2, COLOR_RE, ID_RE, LIMITS, isNum, isVec, validateFont, validatePaint } from "./base.ts";
import { type Layer, KINDS, LAYER_TYPES, kindOf } from "./layers/index.ts";
import type { ValidateCtx } from "./layers/kind.ts";

export * from "./base.ts";
export type { Layer, LayerType } from "./layers/index.ts";
export { LAYER_TYPES } from "./layers/index.ts";
export type { EllipseLayer, LineLayer, PolygonLayer, RectLayer, StarLayer } from "./layers/shapes.ts";
export type { PathLayer } from "./layers/path.ts";
export type { GlyphOverride, TextLayer } from "./layers/text.ts";
export type { GroupLayer } from "./layers/group.ts";
export type { RepeatLayer } from "./layers/repeat.ts";

export interface VectorDoc {
  units?: "px";
  /** Named colors. Anywhere a color goes, a swatch name works too. */
  swatches?: Record<string, string>;
  /** Named fonts. A text layer's font can be one of these names. */
  fonts?: Record<string, FontSpec>;
  artboards: Artboard[];
}

export interface Artboard {
  id: string;
  name?: string;
  size: Vec2;
  /** Color or swatch; omit for transparent. */
  background?: string;
  layers: Layer[];
}

export function emptyDoc(): VectorDoc {
  return { units: "px", artboards: [] };
}

const kindDocs = (compound: boolean) =>
  LAYER_TYPES.filter((t) => !!KINDS[t].children === compound).map((t) => KINDS[t].doc).filter(Boolean).join("\n");

/** The document format in brief, for the MCP CONTRACT and create_doc. */
export function schemaDoc(): string {
  return `Doc: {"units":"px","swatches"?:{name:color},"fonts"?:{name:{family,weight?,style?,axes?}},"artboards":[{"id","name"?,"size":[w,h],"background"?,"layers":[…]}]}. Ids: lowercase slugs, unique across the doc (artboards and layers share one namespace).
Coordinates: px, origin at the artboard's top-left, y down. Layers paint in order: first is at the back.
Shapes:
${kindDocs(false)}
Compound layers take earlier layers of the same artboard, which then draw only through them:
${kindDocs(true)}
Style on any layer: fill (color | swatch | {linear:{angle?, stops:[[color, 0–1],…]}} | {radial:{center?:[fx,fy] (0–1 of the bbox), radius? (0–1), stops}} | null), stroke {color, width?, cap?, join?, dash?}, opacity, blend (CSS mix-blend-mode), shadow {x?, y?, blur?, color?}, blur, hidden. Default fill is black for shapes and text, none for lines and paths with a stroke.
Transform on any layer: scale (n | [sx,sy]), rotate (degrees, clockwise), move [dx,dy], applied in that order about the center of the layer's own bounds. On a group or repeat it moves everything inside.
Refs: artboard | layer | layer:n (repeat instance) | layer.anchor:k (k-th anchor point of a shape or path) | text.glyph:k (the glyph starting at the k-th visible character; whitespace skipped).`;
}

// ---------- refs ----------

const REF_RE = /^([a-z][a-z0-9-]{0,47})(?::([1-9][0-9]{0,3}))?(?:\.(anchor|glyph):([1-9][0-9]{0,4}))?$/;

export interface Ref {
  id: string;
  /** 1-based repeat instance. */
  instance?: number;
  part?: Part;
  /** 1-based anchor or glyph number. */
  index?: number;
}

export function parseRef(s: string): Ref | null {
  const m = REF_RE.exec(String(s ?? "").trim());
  if (!m) return null;
  return {
    id: m[1],
    ...(m[2] ? { instance: Number(m[2]) } : {}),
    ...(m[3] ? { part: m[3] as Part, index: Number(m[4]) } : {}),
  };
}

export function formatRef(id: string, instance?: number, part?: Part, index?: number): string {
  return id + (instance ? `:${instance}` : "") + (part ? `.${part}:${index}` : "");
}

// ---------- layer graph ----------

const BLENDS = ["normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"];

export function instanceCount(l: Layer): number {
  return kindOf(l).instances?.(l) ?? 1;
}

/** Ids a compound layer draws through it. */
export function childrenOf(l: Layer): string[] {
  return kindOf(l).children?.(l) ?? [];
}

// ---------- validation ----------

/**
 * Structural checks before any geometry runs. Compound layers may only take earlier layers of
 * the same artboard, each at most once, so the layer graph is a forest by construction.
 */
export function validate(doc: VectorDoc): Issue[] {
  const issues: Issue[] = [];
  const add: Add = (path, code, message) => issues.push({ path, code, message });
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.artboards)) {
    add("", "bad_doc", 'expected {"artboards": [...]}');
    return issues;
  }
  if (doc.units && doc.units !== "px") add("units", "bad_param", 'units must be "px"');
  const swatches = doc.swatches ?? {};
  if (typeof swatches !== "object" || Array.isArray(swatches)) add("swatches", "bad_param", "swatches must be {name: color}");
  else for (const [k, v] of Object.entries(swatches)) {
    if (!ID_RE.test(k)) add(`swatches.${k}`, "bad_id", `swatch name "${k}" must be a lowercase slug`);
    if (typeof v !== "string" || !COLOR_RE.test(v)) add(`swatches.${k}`, "bad_param", `swatch "${k}": ${JSON.stringify(v)} is not a color`);
  }
  const fonts = doc.fonts ?? {};
  if (typeof fonts !== "object" || Array.isArray(fonts)) add("fonts", "bad_param", "fonts must be {name: {family, weight?, style?}}");
  else for (const [k, v] of Object.entries(fonts)) {
    if (!ID_RE.test(k)) add(`fonts.${k}`, "bad_id", `font name "${k}" must be a lowercase slug`);
    validateFont(v, `fonts.${k}`, `font "${k}"`, {}, add);
  }
  if (doc.artboards.length > LIMITS.artboards) add("artboards", "too_big", `at most ${LIMITS.artboards} artboards`);

  const seen = new Map<string, string>();
  const claim = (id: unknown, path: string) => {
    if (typeof id !== "string" || !ID_RE.test(id)) {
      add(path, "bad_id", `id ${JSON.stringify(id)} must be a lowercase slug (a-z, 0-9, -), starting with a letter`);
      return;
    }
    const prev = seen.get(id);
    if (prev) add(path, "duplicate_id", `id "${id}" is already used at ${prev}`);
    else seen.set(id, path);
  };

  let layerCount = 0, instances = 0;
  doc.artboards.forEach((ab, ai) => {
    const ap = `artboards[${ai}]`;
    claim(ab?.id, `${ap}.id`);
    if (!isVec(ab?.size) || ab.size.some((v) => v <= 0 || v > LIMITS.side)) add(`${ap}.size`, "bad_param", `artboard "${ab?.id}": size must be [w, h], each > 0 and ≤ ${LIMITS.side}`);
    if (ab?.background != null) validatePaint(ab.background, `${ap}.background`, `artboard "${ab.id}"`, swatches, add, false);
    if (!Array.isArray(ab?.layers)) {
      add(`${ap}.layers`, "bad_param", `artboard "${ab?.id}" needs layers: [] (may be empty)`);
      return;
    }
    const earlier = new Set<string>();
    const usedBy = new Map<string, string>();
    ab.layers.forEach((l, i) => {
      const lp = `${ap}.layers[${i}]`;
      const label = `${l?.type ?? "layer"} "${l?.id}"`;
      layerCount++;
      claim(l?.id, `${lp}.id`);
      if (!LAYER_TYPES.includes(l?.type)) {
        add(`${lp}.type`, "unknown_type", `unknown type ${JSON.stringify(l?.type)} (expected ${LAYER_TYPES.join(", ")})`);
        return;
      }
      const at = (key: string) => (key ? `${lp}.${key}` : lp);
      const c: ValidateCtx = {
        path: lp,
        label,
        add,
        swatches,
        fonts,
        issue: (key, code, message) => add(at(key), code, message),
        pos: (key, v) => { if (!isNum(v) || v <= 0) add(at(key), "bad_param", `${label}: ${key} must be a number > 0 (got ${JSON.stringify(v)})`); },
        vec: (key, v) => { if (!isVec(v)) add(at(key), "bad_param", `${label}: ${key} must be [x, y]`); },
        paint: (key, p, lab = label) => validatePaint(p, at(key), lab, swatches, add),
        font: (key, f) => validateFont(f, at(key), label, fonts, add),
        take: (key, ids) => ids.forEach((k, j) => {
          const kp = at(key(j));
          if (k === l.id) add(kp, "forward_ref", `${label}: can't contain itself`);
          else if (!earlier.has(k)) {
            const later = ab.layers.slice(i + 1).some((x) => x?.id === k);
            add(kp, later ? "forward_ref" : "unknown_ref", later ? `${label}: "${k}" comes after it; compound layers take earlier layers (move "${k}" above it in the list)` : `${label}: no earlier layer "${k}" in artboard "${ab.id}"`);
          } else if (usedBy.has(k)) add(kp, "reused", `${label}: "${k}" is already drawn through "${usedBy.get(k)}"; a layer belongs to one group or repeat`);
          else usedBy.set(k, l.id);
        }),
      };
      const kind = kindOf(l);
      const before = issues.length;
      kind.validate(l, c);
      if (kind.instances && issues.length === before) instances += kind.instances(l);

      if (l.fill != null) validatePaint(l.fill, `${lp}.fill`, label, swatches, add);
      if (l.stroke != null) {
        const s = l.stroke;
        if (typeof s !== "object" || Array.isArray(s) || s.color == null) add(`${lp}.stroke`, "bad_param", `${label}: stroke must be {color, width?, cap?, join?, dash?}`);
        else {
          validatePaint(s.color, `${lp}.stroke.color`, label, swatches, add);
          if (s.width != null && (!isNum(s.width) || s.width < 0)) add(`${lp}.stroke.width`, "bad_param", `${label}: stroke width must be ≥ 0`);
          if (s.cap != null && !["butt", "round", "square"].includes(s.cap)) add(`${lp}.stroke.cap`, "bad_param", `${label}: cap must be butt, round or square`);
          if (s.join != null && !["miter", "round", "bevel"].includes(s.join)) add(`${lp}.stroke.join`, "bad_param", `${label}: join must be miter, round or bevel`);
          if (s.dash != null && (!Array.isArray(s.dash) || s.dash.length > 16 || !s.dash.every((v) => isNum(v) && v >= 0))) add(`${lp}.stroke.dash`, "bad_param", `${label}: dash must be up to 16 lengths ≥ 0`);
        }
      }
      if (l.opacity != null && (!isNum(l.opacity) || l.opacity < 0 || l.opacity > 1)) add(`${lp}.opacity`, "bad_param", `${label}: opacity must be 0–1`);
      if (l.blend != null && !BLENDS.includes(l.blend)) add(`${lp}.blend`, "bad_param", `${label}: blend must be one of ${BLENDS.join(", ")}`);
      if (l.rotate != null && !isNum(l.rotate)) add(`${lp}.rotate`, "bad_param", `${label}: rotate must be degrees`);
      if (l.scale != null && !(isNum(l.scale) && l.scale !== 0) && !(isVec(l.scale) && l.scale.every((v) => v !== 0))) add(`${lp}.scale`, "bad_param", `${label}: scale must be a non-zero number or [sx, sy]`);
      if (l.move != null) c.vec("move", l.move);
      if (l.blur != null && (!isNum(l.blur) || l.blur < 0)) add(`${lp}.blur`, "bad_param", `${label}: blur must be ≥ 0`);
      if (l.shadow != null) {
        const s = l.shadow;
        if (!s || typeof s !== "object" || [s.x, s.y, s.blur].some((v) => v != null && !isNum(v))) add(`${lp}.shadow`, "bad_param", `${label}: shadow must be {x?, y?, blur?, color?}`);
        else if (s.color != null) validatePaint(s.color, `${lp}.shadow.color`, label, swatches, add, false);
      }
      if (l.hidden != null && typeof l.hidden !== "boolean") add(`${lp}.hidden`, "bad_param", `${label}: hidden must be true or false`);
      if (typeof l.id === "string") earlier.add(l.id);
    });
  });
  if (layerCount > LIMITS.layers) add("artboards", "too_big", `at most ${LIMITS.layers} layers per doc`);
  if (instances > LIMITS.instances) add("artboards", "too_big", `at most ${LIMITS.instances} repeat instances per doc`);
  return issues;
}
