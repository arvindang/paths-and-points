// What a layer type plugs into: validation, the built node, ref parts, rename and default fill.
// A new layer type is one file in src/layers/ plus a line in src/layers/index.ts.

import type { Add, AssetSet, FontSpec, Issue, Paint, Part } from "../base.ts";
import type { Artboard, Layer, SymbolDef, VectorDoc } from "../schema.ts";
import { type Box, type Geometry, type Matrix, bounds, isIdentity, mul, rect, transform, unionBox } from "../geometry.ts";
import { type FontSet, type SetText, moveGlyphs } from "../text.ts";

/** A layer built into drawable form, in artboard coordinates. */
export interface Node {
  layer: Layer;
  /** data-ref: the layer id, or <repeat>:<n> for an instance wrapper. */
  ref: string;
  geometry?: Geometry;
  fillRule?: "nonzero" | "evenodd";
  text?: SetText;
  children?: Node[];
  clip?: Node;
  /** An image: the asset drawn at `place` (its full natural rect), clipped to `clip`, all under `m`. place is null when the asset is missing. */
  image?: ImageDraw;
  /** The box the layer's own scale/rotate pivot about, when it isn't the drawn bounds (a use with a symbol size). Untransformed. */
  frame?: Box;
}

export interface ImageDraw { src: string; type?: string; m: Matrix; frame: Box; place: Box | null; clip: Box }

const boxGeom = (b: Box) => rect([b.x, b.y], [b.w, b.h]);

export function nodeBox(n: Node): Box | null {
  if (n.layer.hidden && n.ref === n.layer.id) return null;
  if (n.geometry) return bounds(n.geometry);
  if (n.text) return n.text.box;
  if (n.image) return bounds(transform(boxGeom(n.image.frame), n.image.m));
  if (n.clip) return n.clip.geometry ? bounds(n.clip.geometry) : null;
  return unionBox((n.children ?? []).map(nodeBox));
}

export function mapNode(n: Node, m: Matrix): Node {
  if (isIdentity(m)) return n;
  return {
    ...n,
    ...(n.geometry ? { geometry: transform(n.geometry, m) } : {}),
    ...(n.text ? { text: moveGlyphs(n.text, (g) => transform(g, m)) } : {}),
    ...(n.children ? { children: n.children.map((c) => mapNode(c, m)) } : {}),
    ...(n.clip ? { clip: mapNode(n.clip, m) } : {}),
    ...(n.image ? { image: { ...n.image, m: mul(m, n.image.m) } } : {}),
  };
}

export interface ValidateCtx {
  /** JSON path of the layer, e.g. artboards[0].layers[3]. */
  path: string;
  /** `type "id"`, for messages. */
  label: string;
  add: Add;
  /** Issue at path.key. */
  issue(key: string, code: Issue["code"], message: string): void;
  pos(key: string, v: unknown): void;
  vec(key: string, v: unknown): void;
  paint(key: string, p: unknown, label?: string): void;
  font(key: string, f: unknown): void;
  /** Claims earlier layers of the same artboard for a compound layer (forward, unknown and reused refs are issues). */
  take(key: (j: number) => string, ids: string[]): void;
  swatches: Record<string, string>;
  fonts: Record<string, FontSpec>;
  symbols: Record<string, SymbolDef>;
}

export interface BuildCtx {
  doc: VectorDoc;
  fonts: FontSet;
  artboard: Artboard;
  /** Earlier layers of the artboard, already built (for compound layers). */
  built: Map<string, Node>;
  warn(message: string): void;
  /** Uploaded images the doc uses (natural size, type), by src. */
  assets: AssetSet;
  /** Builds a layer list (a symbol's) with every id prefixed, returning its top-level nodes. */
  buildLayers(layers: Layer[], prefix: string): Node[];
}

export interface LayerKind<L extends Layer = Layer> {
  type: L["type"];
  /** Its line(s) in the format the agent reads (schemaDoc). */
  doc: string;
  /** Its own JSON keys, in the canonical order. */
  keys: string[];
  /** Ref parts it has: "anchor" (shapes) and/or "glyph" (text). */
  parts: Part[];
  validate(l: L, c: ValidateCtx): void;
  build(l: L, c: BuildCtx): Node;
  /** Fill when the layer sets none (default black). */
  defaultFill?(l: L): Paint | null;
  /** Earlier layers it draws through it (compound layers). */
  children?(l: L): string[];
  /** Rewrites refs to a renamed layer; true when it changed. */
  rename?(l: L, from: string, to: string): boolean;
  /** Repeat-like layers: how many instances (refs layer:n). */
  instances?(l: L): number;
  /** Extra measured facts for its ref (resolve, the viewer). */
  facts?(l: L, n: Node): Record<string, unknown>;
}
