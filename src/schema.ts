// Paths & Points document: types, ref grammar and validation.
// Environment-neutral: no DOM, no node APIs, no WASM.

export type Vec2 = [number, number];

export interface VectorDoc {
  units?: "px";
  /** Named colors. Anywhere a color goes, a swatch name works too. */
  swatches?: Record<string, string>;
  /** Named fonts. A text layer's font can be one of these names. */
  fonts?: Record<string, FontSpec>;
  artboards: Artboard[];
}

export interface FontSpec {
  family: string;
  weight?: number;
  style?: "normal" | "italic";
}

export interface Artboard {
  id: string;
  name?: string;
  size: Vec2;
  /** Color or swatch; omit for transparent. */
  background?: string;
  layers: Layer[];
}

export interface Gradient {
  linear?: { angle?: number; stops: [string, number][] };
  radial?: { center?: Vec2; radius?: number; stops: [string, number][] };
}
export type Paint = string | Gradient;

export interface Stroke {
  color: Paint;
  width?: number;
  cap?: "butt" | "round" | "square";
  join?: "miter" | "round" | "bevel";
  dash?: number[];
}

export interface Shadow { x?: number; y?: number; blur?: number; color?: string }

interface LayerBase {
  id: string;
  name?: string;
  hidden?: boolean;
  fill?: Paint | null;
  stroke?: Stroke | null;
  opacity?: number;
  blend?: string;
  /** Degrees, clockwise, about the center of the layer's own bounding box. */
  rotate?: number;
  /** Uniform or [sx, sy], about the same center. Negative flips. */
  scale?: number | Vec2;
  /** [dx, dy] after scale and rotate. */
  move?: Vec2;
  shadow?: Shadow;
  blur?: number;
  note?: string;
}

export interface RectLayer extends LayerBase { type: "rect"; at: Vec2; size: Vec2; radius?: number }
export interface EllipseLayer extends LayerBase { type: "ellipse"; center: Vec2; radius: number | Vec2 }
export interface PolygonLayer extends LayerBase { type: "polygon"; center: Vec2; radius: number; sides: number }
export interface StarLayer extends LayerBase { type: "star"; center: Vec2; radius: number; inner: number; points: number }
export interface LineLayer extends LayerBase { type: "line"; from: Vec2; to: Vec2 }
export interface PathLayer extends LayerBase { type: "path"; d: string; fillRule?: "nonzero" | "evenodd" }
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
export interface GroupLayer extends LayerBase { type: "group"; of: string[]; clip?: string }
export interface RepeatLayer extends LayerBase {
  type: "repeat";
  of: string;
  linear?: { count: number; step: Vec2 };
  grid?: { count: Vec2; step: Vec2 };
  radial?: { count: number; center: Vec2; angle?: number };
}

export type Layer =
  | RectLayer | EllipseLayer | PolygonLayer | StarLayer | LineLayer | PathLayer | TextLayer | GroupLayer | RepeatLayer;
export type LayerType = Layer["type"];
export const LAYER_TYPES: LayerType[] = ["rect", "ellipse", "polygon", "star", "line", "path", "text", "group", "repeat"];

export function emptyDoc(): VectorDoc {
  return { units: "px", artboards: [] };
}

/** The document format in brief, for the MCP CONTRACT and create_doc. */
export function schemaDoc(): string {
  return `Doc: {"units":"px","swatches"?:{name:color},"fonts"?:{name:{family,weight?,style?}},"artboards":[{"id","name"?,"size":[w,h],"background"?,"layers":[…]}]}. Ids: lowercase slugs, unique across the doc (artboards and layers share one namespace).
Coordinates: px, origin at the artboard's top-left, y down. Layers paint in order: first is at the back.
Shapes:
- rect {at:[x,y] (top-left), size:[w,h], radius?}
- ellipse {center:[x,y], radius: r | [rx,ry]}
- polygon {center, radius, sides} · star {center, radius, inner, points}
- line {from:[x,y], to:[x,y]} (stroke only)
- path {d: SVG path data (M L H V C S Q T A Z, absolute or relative), fillRule?: "nonzero"|"evenodd"}
- text {text ("\\n" breaks lines), at:[x,y] (first baseline; x is the align edge), font: name | {family, weight?, style?}, size, tracking? (1/1000 em), leading? (px), align?: start|center|end, kerning? (default true), glyphs?: {"<n>": {move?, rotate?, scale?, fill?, hidden?}}}. Text is set from the font's outlines (Google Fonts families, static weights; kerning, no ligatures) and drawn as paths, one glyph per character.
Compound layers take earlier layers of the same artboard, which then draw only through them:
- group {of:[ids], clip?: id} (clip: one of the ids, used as a clipping mask)
- repeat {of: id, one of linear:{count, step:[dx,dy]} | grid:{count:[nx,ny], step:[dx,dy]} | radial:{count, center:[x,y], angle? (total sweep, default 360)}}. Instance n (from 1) is <id>:<n>.
Style on any layer: fill (color | swatch | {linear:{angle?, stops:[[color, 0–1],…]}} | {radial:{center?:[fx,fy] (0–1 of the bbox), radius? (0–1), stops}} | null), stroke {color, width?, cap?, join?, dash?}, opacity, blend (CSS mix-blend-mode), shadow {x?, y?, blur?, color?}, blur, hidden. Default fill is black for shapes and text, none for lines and paths with a stroke.
Transform on any layer: scale (n | [sx,sy]), rotate (degrees, clockwise), move [dx,dy], applied in that order about the center of the layer's own bounds. On a group or repeat it moves everything inside.
Refs: artboard | layer | layer:n (repeat instance) | layer.anchor:k (k-th anchor point of a shape or path) | text.glyph:k (k-th glyph, whitespace skipped).`;
}

// ---------- refs ----------

export const ID_RE = /^[a-z][a-z0-9-]{0,47}$/;
const REF_RE = /^([a-z][a-z0-9-]{0,47})(?::([1-9][0-9]{0,3}))?(?:\.(anchor|glyph):([1-9][0-9]{0,4}))?$/;

export type Part = "anchor" | "glyph";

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

// ---------- validation ----------

export interface Issue {
  path: string;
  code: "bad_doc" | "bad_id" | "duplicate_id" | "unknown_type" | "bad_param" | "bad_ref" | "unknown_ref" | "forward_ref" | "reused" | "bad_op" | "too_big";
  message: string;
}

export const LIMITS = { layers: 2000, artboards: 50, instances: 2000, pathChars: 200_000, textChars: 2000, side: 20_000 };

const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isVec = (x: unknown): x is Vec2 => Array.isArray(x) && x.length === 2 && x.every(isNum);
/** Colors land in SVG attributes, so the character set is closed: hex, names and CSS color functions. */
export const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30}|(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\([0-9a-zA-Z.,%\s/+-]{1,80}\))$/;
const BLENDS = ["normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"];

export function instanceCount(l: Layer): number {
  if (l.type !== "repeat") return 1;
  if (l.linear) return l.linear.count;
  if (l.grid) return l.grid.count[0] * l.grid.count[1];
  if (l.radial) return l.radial.count;
  return 1;
}

/** Ids a compound layer draws through it. */
export function childrenOf(l: Layer): string[] {
  if (l.type === "group") return Array.isArray(l.of) ? l.of : [];
  if (l.type === "repeat") return typeof l.of === "string" ? [l.of] : [];
  return [];
}

type Add = (path: string, code: Issue["code"], message: string) => void;

function validatePaint(p: unknown, path: string, label: string, swatches: Record<string, string>, add: Add, allowGradient = true) {
  if (typeof p === "string") {
    if (!(p in swatches) && !COLOR_RE.test(p)) add(path, "bad_param", `${label}: ${JSON.stringify(p)} is not a color (hex, CSS name, rgb()/hsl()/oklch()) or a swatch`);
    return;
  }
  const g = p as Gradient;
  if (!allowGradient || !g || typeof g !== "object" || Array.isArray(g) || (!g.linear === !g.radial)) {
    add(path, "bad_param", `${label}: expected a color${allowGradient ? ', a swatch, {"linear": …} or {"radial": …}' : " or a swatch"}`);
    return;
  }
  const spec = (g.linear ?? g.radial)!;
  if (!Array.isArray(spec.stops) || spec.stops.length < 2 || spec.stops.length > 32) {
    add(`${path}.stops`, "bad_param", `${label}: a gradient needs 2–32 stops, each [color, offset 0–1]`);
    return;
  }
  spec.stops.forEach((s, i) => {
    if (!Array.isArray(s) || s.length !== 2 || !isNum(s[1]) || s[1] < 0 || s[1] > 1) add(`${path}.stops[${i}]`, "bad_param", `${label}: stop ${i} must be [color, offset 0–1]`);
    else validatePaint(s[0], `${path}.stops[${i}]`, label, swatches, add, false);
  });
  if (g.linear && g.linear.angle != null && !isNum(g.linear.angle)) add(`${path}.angle`, "bad_param", `${label}: angle must be degrees`);
  if (g.radial?.center != null && !isVec(g.radial.center)) add(`${path}.center`, "bad_param", `${label}: center must be [fx, fy], fractions of the bounding box`);
  if (g.radial?.radius != null && (!isNum(g.radial.radius) || g.radial.radius <= 0)) add(`${path}.radius`, "bad_param", `${label}: radius must be > 0 (a fraction of the bounding box)`);
}

function validateFont(f: unknown, path: string, label: string, fonts: Record<string, FontSpec>, add: Add) {
  if (typeof f === "string") {
    if (!(f in fonts)) add(path, "unknown_ref", `${label}: no font named "${f}" in fonts (${Object.keys(fonts).join(", ") || "none defined"}); or pass {family, weight?, style?}`);
    return;
  }
  const s = f as FontSpec;
  if (!s || typeof s !== "object" || typeof s.family !== "string" || !/^[A-Za-z0-9 ._-]{1,64}$/.test(s.family)) {
    add(path, "bad_param", `${label}: font must be a fonts name or {family, weight?, style?}`);
    return;
  }
  if (s.weight != null && (!Number.isInteger(s.weight) || s.weight < 100 || s.weight > 900 || s.weight % 100)) add(`${path}.weight`, "bad_param", `${label}: weight must be 100, 200, … 900`);
  if (s.style != null && s.style !== "normal" && s.style !== "italic") add(`${path}.style`, "bad_param", `${label}: style must be normal or italic`);
}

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
    const earlier = new Map<string, Layer>();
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
      const pos = (k: string, v: unknown) => {
        if (!isNum(v) || v <= 0) add(`${lp}.${k}`, "bad_param", `${label}: ${k} must be a number > 0 (got ${JSON.stringify(v)})`);
      };
      const vec = (k: string, v: unknown) => {
        if (!isVec(v)) add(`${lp}.${k}`, "bad_param", `${label}: ${k} must be [x, y]`);
      };
      switch (l.type) {
        case "rect":
          vec("at", l.at);
          if (!isVec(l.size) || l.size.some((v) => v <= 0)) add(`${lp}.size`, "bad_param", `${label}: size must be [w, h], each > 0`);
          if (l.radius != null && (!isNum(l.radius) || l.radius < 0)) add(`${lp}.radius`, "bad_param", `${label}: radius must be ≥ 0`);
          break;
        case "ellipse":
          vec("center", l.center);
          if (!(isNum(l.radius) && l.radius > 0) && !(isVec(l.radius) && l.radius.every((v) => v > 0))) add(`${lp}.radius`, "bad_param", `${label}: radius must be r or [rx, ry], > 0`);
          break;
        case "polygon":
          vec("center", l.center); pos("radius", l.radius);
          if (!Number.isInteger(l.sides) || l.sides < 3 || l.sides > 360) add(`${lp}.sides`, "bad_param", `${label}: sides must be an integer 3–360`);
          break;
        case "star":
          vec("center", l.center); pos("radius", l.radius); pos("inner", l.inner);
          if (!Number.isInteger(l.points) || l.points < 2 || l.points > 360) add(`${lp}.points`, "bad_param", `${label}: points must be an integer 2–360`);
          break;
        case "line":
          vec("from", l.from); vec("to", l.to);
          break;
        case "path":
          if (typeof l.d !== "string" || !l.d.trim()) add(`${lp}.d`, "bad_param", `${label}: d must be SVG path data`);
          else if (l.d.length > LIMITS.pathChars) add(`${lp}.d`, "too_big", `${label}: d is ${l.d.length} characters (limit ${LIMITS.pathChars})`);
          else {
            const e = pathDataError(l.d);
            if (e) add(`${lp}.d`, "bad_param", `${label}: ${e}`);
          }
          if (l.fillRule != null && l.fillRule !== "nonzero" && l.fillRule !== "evenodd") add(`${lp}.fillRule`, "bad_param", `${label}: fillRule must be nonzero or evenodd`);
          break;
        case "text":
          if (typeof l.text !== "string" || !l.text.length) add(`${lp}.text`, "bad_param", `${label}: text must be a non-empty string`);
          else if (l.text.length > LIMITS.textChars) add(`${lp}.text`, "too_big", `${label}: at most ${LIMITS.textChars} characters`);
          vec("at", l.at); pos("size", l.size);
          validateFont(l.font, `${lp}.font`, label, fonts, add);
          if (l.tracking != null && !isNum(l.tracking)) add(`${lp}.tracking`, "bad_param", `${label}: tracking must be a number (1/1000 em)`);
          if (l.leading != null) pos("leading", l.leading);
          if (l.align != null && !["start", "center", "end"].includes(l.align)) add(`${lp}.align`, "bad_param", `${label}: align must be start, center or end`);
          if (l.glyphs != null) {
            if (typeof l.glyphs !== "object" || Array.isArray(l.glyphs)) add(`${lp}.glyphs`, "bad_param", `${label}: glyphs must be {"<n>": {…}}`);
            else for (const [k, g] of Object.entries(l.glyphs)) {
              const gp = `${lp}.glyphs.${k}`;
              if (!/^[1-9][0-9]{0,4}$/.test(k)) add(gp, "bad_param", `${label}: glyph keys are glyph numbers from 1 ("3"), got "${k}"`);
              if (!g || typeof g !== "object") { add(gp, "bad_param", `${label}: glyph ${k} must be {move?, rotate?, scale?, fill?, hidden?}`); continue; }
              if (g.move != null && !isVec(g.move)) add(`${gp}.move`, "bad_param", `${label}: glyph ${k} move must be [dx, dy]`);
              if (g.rotate != null && !isNum(g.rotate)) add(`${gp}.rotate`, "bad_param", `${label}: glyph ${k} rotate must be degrees`);
              if (g.scale != null && !(isNum(g.scale) && g.scale > 0)) add(`${gp}.scale`, "bad_param", `${label}: glyph ${k} scale must be > 0`);
              if (g.fill != null) validatePaint(g.fill, `${gp}.fill`, `${label} glyph ${k}`, swatches, add);
            }
          }
          break;
        case "group":
        case "repeat": {
          const kids = l.type === "group" ? l.of : [l.of];
          if (l.type === "group" && (!Array.isArray(l.of) || l.of.length === 0)) {
            add(`${lp}.of`, "bad_param", `${label}: of must list at least one earlier layer id`);
            break;
          }
          if (l.type === "repeat" && typeof l.of !== "string") {
            add(`${lp}.of`, "bad_param", `${label}: of must be one earlier layer id`);
            break;
          }
          kids.forEach((k, j) => {
            const kp = l.type === "group" ? `${lp}.of[${j}]` : `${lp}.of`;
            if (k === l.id) add(kp, "forward_ref", `${label}: can't contain itself`);
            else if (!earlier.has(k)) {
              const later = ab.layers.slice(i + 1).some((x) => x?.id === k);
              add(kp, later ? "forward_ref" : "unknown_ref", later ? `${label}: "${k}" comes after it; compound layers take earlier layers (move "${k}" above it in the list)` : `${label}: no earlier layer "${k}" in artboard "${ab.id}"`);
            } else if (usedBy.has(k)) add(kp, "reused", `${label}: "${k}" is already drawn through "${usedBy.get(k)}"; a layer belongs to one group or repeat`);
            else usedBy.set(k, l.id);
          });
          if (l.type === "group" && l.clip != null && !l.of.includes(l.clip)) add(`${lp}.clip`, "bad_ref", `${label}: clip "${l.clip}" must be one of of`);
          if (l.type === "repeat") {
            const kinds = (["linear", "grid", "radial"] as const).filter((k) => l[k] != null);
            const count = (c: unknown) => Number.isInteger(c) && (c as number) >= 1 && (c as number) <= 1000;
            if (kinds.length !== 1) add(lp, "bad_param", `${label}: needs exactly one of linear, grid, radial`);
            else if (l.linear && (!count(l.linear.count) || !isVec(l.linear.step))) add(`${lp}.linear`, "bad_param", `${label}: linear needs {count: 1–1000, step: [dx, dy]}`);
            else if (l.grid && (!Array.isArray(l.grid.count) || !l.grid.count.every(count) || !isVec(l.grid.step))) add(`${lp}.grid`, "bad_param", `${label}: grid needs {count: [nx, ny], step: [dx, dy]}`);
            else if (l.radial && (!count(l.radial.count) || !isVec(l.radial.center) || (l.radial.angle != null && !isNum(l.radial.angle)))) add(`${lp}.radial`, "bad_param", `${label}: radial needs {count: 1–1000, center: [x, y], angle?: degrees}`);
            else instances += instanceCount(l);
          }
          break;
        }
      }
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
      if (l.move != null) vec("move", l.move);
      if (l.blur != null && (!isNum(l.blur) || l.blur < 0)) add(`${lp}.blur`, "bad_param", `${label}: blur must be ≥ 0`);
      if (l.shadow != null) {
        const s = l.shadow;
        if (!s || typeof s !== "object" || [s.x, s.y, s.blur].some((v) => v != null && !isNum(v))) add(`${lp}.shadow`, "bad_param", `${label}: shadow must be {x?, y?, blur?, color?}`);
        else if (s.color != null) validatePaint(s.color, `${lp}.shadow.color`, label, swatches, add, false);
      }
      if (l.hidden != null && typeof l.hidden !== "boolean") add(`${lp}.hidden`, "bad_param", `${label}: hidden must be true or false`);
      if (typeof l.id === "string") earlier.set(l.id, l);
    });
  });
  if (layerCount > LIMITS.layers) add("artboards", "too_big", `at most ${LIMITS.layers} layers per doc`);
  if (instances > LIMITS.instances) add("artboards", "too_big", `at most ${LIMITS.instances} repeat instances per doc`);
  return issues;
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
