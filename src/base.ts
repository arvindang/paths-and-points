// Primitives every layer kind shares: value types, the style fields of LayerBase, issue codes,
// limits and the paint/font checkers. Imports nothing, so layer kinds and schema.ts can both use it.

export type Vec2 = [number, number];

export interface FontSpec {
  family: string;
  weight?: number;
  style?: "normal" | "italic";
  /** Variable font axes by tag ({wght: 650, wdth: 90, opsz: 32}); setting any uses the family's variable font. */
  axes?: Record<string, number>;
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

export interface LayerBase {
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

/** Sub-parts a ref can point at: layer.anchor:k, text.glyph:k. */
export type Part = "anchor" | "glyph";

export interface Issue {
  path: string;
  code: "bad_doc" | "bad_id" | "duplicate_id" | "unknown_type" | "bad_param" | "bad_ref" | "unknown_ref" | "forward_ref" | "reused" | "bad_op" | "too_big";
  message: string;
}
export type Add = (path: string, code: Issue["code"], message: string) => void;

export const LIMITS = { layers: 2000, artboards: 50, instances: 2000, pathChars: 200_000, textChars: 2000, side: 20_000 };

export const ID_RE = /^[a-z][a-z0-9-]{0,47}$/;
export const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
export const isVec = (x: unknown): x is Vec2 => Array.isArray(x) && x.length === 2 && x.every(isNum);
/** Colors land in SVG attributes, so the character set is closed: hex, names and CSS color functions. */
export const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30}|(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\([0-9a-zA-Z.,%\s/+-]{1,80}\))$/;

export function validatePaint(p: unknown, path: string, label: string, swatches: Record<string, string>, add: Add, allowGradient = true) {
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

export function validateFont(f: unknown, path: string, label: string, fonts: Record<string, FontSpec>, add: Add) {
  if (typeof f === "string") {
    if (!(f in fonts)) add(path, "unknown_ref", `${label}: no font named "${f}" in fonts (${Object.keys(fonts).join(", ") || "none defined"}); or pass {family, weight?, style?}`);
    return;
  }
  const s = f as FontSpec;
  if (!s || typeof s !== "object" || typeof s.family !== "string" || !/^[A-Za-z0-9 ._-]{1,64}$/.test(s.family)) {
    add(path, "bad_param", `${label}: font must be a fonts name or {family, weight?, style?, axes?}`);
    return;
  }
  if (s.axes != null) {
    if (typeof s.axes !== "object" || Array.isArray(s.axes)) add(`${path}.axes`, "bad_param", `${label}: axes must be {tag: value}, e.g. {"wght": 650, "opsz": 32}`);
    else for (const [tag, v] of Object.entries(s.axes)) {
      if (!/^[A-Za-z0-9]{4}$/.test(tag)) add(`${path}.axes.${tag}`, "bad_param", `${label}: axis tags are 4 letters (wght, wdth, opsz, slnt, ital or a custom one like GRAD), got "${tag}"`);
      else if (!isNum(v)) add(`${path}.axes.${tag}`, "bad_param", `${label}: axis ${tag} must be a number`);
    }
    if (s.weight != null && (!isNum(s.weight) || s.weight < 1 || s.weight > 1000)) add(`${path}.weight`, "bad_param", `${label}: weight must be 1–1000 on a variable font`);
  } else if (s.weight != null && (!Number.isInteger(s.weight) || s.weight < 100 || s.weight > 900 || s.weight % 100)) add(`${path}.weight`, "bad_param", `${label}: weight must be 100, 200, … 900 (or any 1–1000 with axes, on a variable font)`);
  if (s.style != null && s.style !== "normal" && s.style !== "italic") add(`${path}.style`, "bad_param", `${label}: style must be normal or italic`);
}

/** An uploaded image as render sees it: natural size in px and its MIME type. Keyed by src (content hash). */
export interface AssetInfo { w: number; h: number; type: string }
export type AssetSet = Map<string, AssetInfo>;
/** Image layer src: the first 24 hex chars of the upload's SHA-256 (scoped to the doc). */
export const SRC_RE = /^[0-9a-f]{24}$/;
